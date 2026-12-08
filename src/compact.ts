import { noulAnswer } from './request.js';
import { salvageIdentifiers } from './salvage.js';
import { collectToolCalls, estimateTokens, fitState, safeCutEnd } from './state.js';
import {
  applyTextDecisions,
  collectTextBlocks,
  decideText,
  textCandidates,
  textQuestionsFor,
} from './text.js';
import type {
  CallAction,
  CallAnswer,
  CallDecision,
  CompactOptions,
  CompactResult,
  CompactionState,
  JevAsker,
  JevQuestions,
  Message,
  ResolvedCompactOptions,
  TextAnswer,
  TextBlock,
  TextDecision,
  ToolCall,
  ToolUse,
} from './types.js';

export const DEFAULT_OPTIONS: ResolvedCompactOptions = {
  goal: '',
  instructions: '',
  keepThreshold: 0.6,
  preserveRecentMessages: 6,
  maxStateTokens: 25_000,
  maxRequestTokens: 30_000,
  stateCostPerQuestion: 0,
  maxExpandedTokens: 0,
  truncateHeadChars: 150,
  salvageMaxChars: 600,
  injectedMinChars: 1000,
  replyMinChars: 2000,
};

/** Tokens the request envelope (`model`, key names) adds around state and questions. */
const REQUEST_OVERHEAD_TOKENS = 20;

/** Jev answers between 1 and 128 questions per request. One call asks two, one text block one. */
const MAX_QUESTIONS = 128;

function finite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function resolveOptions(options: CompactOptions = {}): ResolvedCompactOptions {
  return {
    goal: options.goal ?? DEFAULT_OPTIONS.goal,
    instructions: options.instructions ?? DEFAULT_OPTIONS.instructions,
    keepThreshold: finite(options.keepThreshold, DEFAULT_OPTIONS.keepThreshold),
    preserveRecentMessages: Math.max(
      0,
      Math.floor(
        finite(options.preserveRecentMessages, DEFAULT_OPTIONS.preserveRecentMessages),
      ),
    ),
    maxStateTokens: Math.max(1, finite(options.maxStateTokens, DEFAULT_OPTIONS.maxStateTokens)),
    maxRequestTokens: Math.max(
      1,
      finite(options.maxRequestTokens, DEFAULT_OPTIONS.maxRequestTokens),
    ),
    stateCostPerQuestion: Math.max(
      0,
      Math.floor(finite(options.stateCostPerQuestion, DEFAULT_OPTIONS.stateCostPerQuestion)),
    ),
    maxExpandedTokens: Math.max(
      0,
      Math.floor(finite(options.maxExpandedTokens, DEFAULT_OPTIONS.maxExpandedTokens)),
    ),
    truncateHeadChars: Math.max(
      0,
      Math.floor(finite(options.truncateHeadChars, DEFAULT_OPTIONS.truncateHeadChars)),
    ),
    salvageMaxChars: Math.max(
      0,
      Math.floor(finite(options.salvageMaxChars, DEFAULT_OPTIONS.salvageMaxChars)),
    ),
    injectedMinChars: Math.max(
      0,
      Math.floor(finite(options.injectedMinChars, DEFAULT_OPTIONS.injectedMinChars)),
    ),
    replyMinChars: Math.max(
      0,
      Math.floor(finite(options.replyMinChars, DEFAULT_OPTIONS.replyMinChars)),
    ),
  };
}

/** The two `noul` questions asked about one call: keep the call, keep its result. */
export function questionsFor(call: ToolCall): JevQuestions {
  return {
    [`call_${call.id}`]: {
      type: 'noul',
      instructions: `The assistant's next steps depend on tool call ${call.id} (${call.tool}): what it did or what it found is still relevant to the open task`,
    },
    [`result_${call.id}`]: {
      type: 'noul',
      instructions: `The assistant will need exact details from the output of tool call ${call.id} (${call.tool}, ${call.resultChars} chars), such as values, paths, errors or ids, that later messages do not restate`,
    },
  };
}

/**
 * Splits the candidate calls into batches that Jev accepts: at most
 * `MAX_CALLS_PER_REQUEST` calls, whose questions together with the (always
 * complete) state fit one request.
 */
export function batchCalls(
  calls: readonly ToolCall[],
  stateTokens: number,
  options: Pick<ResolvedCompactOptions, 'maxRequestTokens'> & {
    stateCostPerQuestion?: number;
    maxExpandedTokens?: number;
  },
): ToolCall[][] {
  return batchItems(calls, questionsFor, stateTokens, options);
}

/**
 * Splits any items into batches that Jev accepts: at most `MAX_QUESTIONS`
 * questions, whose tokens together with the (always complete) state fit one
 * request.
 */
export function batchItems<T>(
  items: readonly T[],
  questionsOf: (item: T) => JevQuestions,
  stateTokens: number,
  options: Pick<ResolvedCompactOptions, 'maxRequestTokens'> & {
    stateCostPerQuestion?: number;
    maxExpandedTokens?: number;
  },
): T[][] {
  const perQuestion = options.stateCostPerQuestion ?? 0;
  const budget = options.maxRequestTokens - stateTokens - REQUEST_OVERHEAD_TOKENS;
  const expandedLimit = options.maxExpandedTokens ?? 0;
  const expandedCeiling = expandedLimit > 0 ? expandedLimit : Number.POSITIVE_INFINITY;
  const exceedsExpanded = (questions: number, questionTokens: number): boolean =>
    questions * stateTokens + questionTokens > expandedCeiling;
  const batches: T[][] = [];
  let current: T[] = [];
  let currentTokens = 0;
  let currentQuestions = 0;
  for (const item of items) {
    const questions = questionsOf(item);
    const asked = Object.keys(questions).length;
    const tokens = estimateTokens(JSON.stringify(questions)) + asked * perQuestion;
    if (
      current.length > 0 &&
      (currentTokens + tokens > budget ||
        currentQuestions + asked > MAX_QUESTIONS ||
        exceedsExpanded(currentQuestions + asked, currentTokens + tokens))
    ) {
      batches.push(current);
      current = [];
      currentTokens = 0;
      currentQuestions = 0;
    }
    if (current.length === 0) {
      if (tokens > budget) {
        throw new Error(
          `state leaves no room for questions (~${stateTokens} of ${options.maxRequestTokens} tokens)`,
        );
      }
      if (exceedsExpanded(asked, tokens)) {
        throw new Error(
          `state of ~${stateTokens} tokens leaves no room for questions under the ${expandedLimit}-token expanded limit`,
        );
      }
    }
    current.push(item);
    currentTokens += tokens;
    currentQuestions += asked;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function decideCall(
  call: Pick<ToolCall, 'id' | 'tool' | 'pinned' | 'tool_use_id'>,
  answer: CallAnswer,
  options: Pick<ResolvedCompactOptions, 'keepThreshold'>,
): CallDecision {
  const base = { id: call.id, tool_use_id: call.tool_use_id, tool: call.tool, ...answer };
  if (call.pinned) return { ...base, action: 'keep', reason: 'pinned' };
  if (answer.keepResult >= options.keepThreshold) {
    return { ...base, action: 'keep', reason: 'kept' };
  }
  if (answer.keepCall >= options.keepThreshold) {
    return { ...base, action: 'drop_result', reason: 'result_dropped' };
  }
  return { ...base, action: 'drop_call', reason: 'call_dropped' };
}

type Item = { call: ToolCall } | { block: TextBlock };

function itemQuestions(item: Item): JevQuestions {
  return 'call' in item ? questionsFor(item.call) : textQuestionsFor(item.block);
}

async function askBatch(
  asker: JevAsker,
  state: CompactionState,
  batch: readonly Item[],
): Promise<{ calls: Map<string, CallAnswer>; texts: Map<string, TextAnswer> }> {
  const questions: JevQuestions = Object.assign({}, ...batch.map(itemQuestions));
  const { answers } = await asker.ask(state, questions);
  const calls = new Map<string, CallAnswer>();
  const texts = new Map<string, TextAnswer>();
  for (const item of batch) {
    if ('call' in item) {
      calls.set(item.call.id, {
        keepCall: noulAnswer(answers, `call_${item.call.id}`),
        keepResult: noulAnswer(answers, `result_${item.call.id}`),
      });
    } else {
      texts.set(item.block.id, { keep: noulAnswer(answers, `text_${item.block.id}`) });
    }
  }
  return { calls, texts };
}

/**
 * A dropped result: its first `headChars` characters, a one-line note, and a
 * capped salvaged block when `salvageMaxChars` is positive. Direct callers that
 * omit `salvageMaxChars` get the old note with no block.
 */
export function truncatedResultText(
  text: string,
  isError: boolean,
  headChars: number,
  salvageMaxChars = 0,
): string {
  if (text.length <= headChars + 120) return text;
  const end = headChars > 0 ? safeCutEnd(text, headChars) : 0;
  const head = end > 0 ? `${text.slice(0, end)}\n` : '';
  const note = `[fast-jev-compaction truncated ${text.length - end} chars of this tool result${
    isError ? ' (error)' : ''
  }; re-run the tool if needed]`;
  const salvaged = salvageMaxChars > 0 ? salvageIdentifiers(text, salvageMaxChars) : '';
  return `${head}${note}${salvaged ? `\n${salvaged}` : ''}`;
}

/**
 * Rebuilds the conversation from the decisions. A dropped call disappears
 * together with its result; a dropped result keeps a bounded head, note and
 * (when `maxChars` is positive) a capped salvaged block.
 * Messages that lose all their content are removed; untouched messages are
 * returned as the same objects they came in as.
 */
export function applyDecisions(
  messages: readonly Message[],
  decisions: readonly CallDecision[],
  calls: readonly ToolCall[],
  headChars: number,
  maxChars = 0,
): Message[] {
  const byId = new Map(calls.map((call) => [call.id, call]));
  const actions = new Map<string, CallDecision['action']>();
  for (const decision of decisions) {
    const call = byId.get(decision.id);
    if (call && decision.action !== 'keep') actions.set(call.tool_use_id, decision.action);
  }
  return applyActions(messages, actions, headChars, maxChars);
}

/**
 * `applyDecisions` keyed by `tool_use_id`: `drop_call` removes the tool_use
 * and its tool_result, `drop_result` truncates the result to `headChars`
 * plus up to `maxChars` of salvaged identifiers,
 * `keep` (or no entry) leaves the call alone. Messages that lose all their
 * content are removed; untouched messages are the same objects.
 */
export function applyActions(
  messages: readonly Message[],
  actions: ReadonlyMap<string, CallAction>,
  headChars: number,
  maxChars = 0,
): Message[] {
  const kept: Message[] = [];
  for (const message of messages) {
    const touched =
      message.toolUses.some((tool) => actions.has(tool.tool_use_id)) ||
      (message.toolResults ?? []).some((result) => actions.has(result.tool_use_id));
    if (!touched) {
      kept.push(message);
      continue;
    }
    const toolUses = message.toolUses
      .filter((tool) => actions.get(tool.tool_use_id) !== 'drop_call')
      .map((tool) => {
        if (actions.get(tool.tool_use_id) !== 'drop_result') return tool;
        const text = truncatedResultText(
          tool.text ?? '',
          tool.isError ?? false,
          headChars,
          maxChars,
        );
        if ((tool.text ?? '') === text) return tool;
        const copy: ToolUse = {
          tool_use_id: tool.tool_use_id,
          tool: tool.tool,
          input: tool.input,
          text,
        };
        if (tool.isError) copy.isError = true;
        return copy;
      });
    const toolResults = (message.toolResults ?? [])
      .filter((result) => actions.get(result.tool_use_id) !== 'drop_call')
      .map((result) => {
        if (actions.get(result.tool_use_id) !== 'drop_result') return result;
        const text = truncatedResultText(result.text, result.isError ?? false, headChars, maxChars);
        return text === result.text
          ? result
          : {
              tool_use_id: result.tool_use_id,
              text,
              isError: result.isError,
            };
      });
    if (
      !message.toolUses.some(
        (tool) => actions.get(tool.tool_use_id) === 'drop_call',
      ) &&
      !(message.toolResults ?? []).some(
        (result) => actions.get(result.tool_use_id) === 'drop_call',
      ) &&
      toolUses.every((tool, index) => tool === message.toolUses[index]) &&
      toolResults.every(
        (result, index) => result === message.toolResults?.[index],
      )
    ) {
      kept.push(message);
      continue;
    }
    if (message.text.trim().length === 0 && toolUses.length === 0 && toolResults.length === 0) {
      continue;
    }
    const rebuilt: Message = { role: message.role, text: message.text, toolUses };
    if (toolResults.length > 0) rebuilt.toolResults = toolResults;
    kept.push(rebuilt);
  }
  return kept;
}

/** Characters of text, tool input and tool output a message holds. */
export function messageChars(message: Message): number {
  let total = message.text.length;
  for (const tool of message.toolUses) {
    try {
      total += JSON.stringify(tool.input).length;
    } catch {
      total += 20;
    }
  }
  for (const result of message.toolResults ?? []) total += result.text.length;
  return total;
}

export function reductionRatio(result: Pick<CompactResult, 'stats'>): number {
  const { charsBefore, charsAfter } = result.stats;
  return charsBefore === 0 ? 0 : (charsBefore - charsAfter) / charsBefore;
}

/**
 * False only for a run that judged candidates and dropped every one of them:
 * the largest reduction this library can produce is also the least
 * informative, and applying it leaves the narration with no evidence behind it.
 * A `drop_result` counts as a signal: that call survives as a note the
 * assistant can re-run from.
 */
export function hasKeepSignal(result: Pick<CompactResult, 'decisions'>): boolean {
  const judged = result.decisions.filter((decision) => decision.reason !== 'pinned');
  return judged.length === 0 || judged.some((decision) => decision.action !== 'drop_call');
}

function count<D extends { reason: string }>(decisions: readonly D[], reason: D['reason']): number {
  return decisions.filter((decision) => decision.reason === reason).length;
}

/**
 * Compacts a transcript by asking Jev, for every tool call outside the pinned
 * first and newest messages, whether the call and whether its result must
 * stay, and for every injected text block (skill bodies, command output,
 * reminders) and long assistant reply whether it must stay verbatim. Blocks
 * repeated later are dropped without asking. The whole history (results
 * omitted, fitted into `maxStateTokens`) is sent as state with every batch of
 * questions. Throws when Jev fails or the history cannot be fitted; the caller
 * decides whether to fall back.
 */
export async function compact(
  messages: readonly Message[],
  asker: JevAsker,
  options: CompactOptions = {},
): Promise<CompactResult> {
  const started = Date.now();
  const resolved = resolveOptions(options);
  const calls = collectToolCalls(messages, resolved.preserveRecentMessages);
  const candidates = calls.filter((call) => !call.pinned);
  const blocks = collectTextBlocks(messages, resolved);
  const textAsked = textCandidates(blocks, resolved);
  const charsBefore = messages.reduce((sum, message) => sum + messageChars(message), 0);

  let fitted: { tokens: number; stage: string } = { tokens: 0, stage: '' };
  let batches: Item[][] = [];
  let failedRequests = 0;
  const answers = new Map<string, CallAnswer>();
  const textAnswers = new Map<string, TextAnswer>();
  const items: Item[] = [
    ...candidates.map((call) => ({ call })),
    ...textAsked.map((block) => ({ block })),
  ];
  if (items.length > 0) {
    const state = fitState(messages, calls, resolved, blocks);
    fitted = state;
    batches = batchItems(items, itemQuestions, state.tokens, resolved);
    let firstFailure: unknown;
    const answered = await Promise.all(
      batches.map((batch) =>
        askBatch(asker, state.state, batch).catch((error: unknown) => {
          failedRequests += 1;
          firstFailure ??= error;
          return { calls: new Map<string, CallAnswer>(), texts: new Map<string, TextAnswer>() };
        }),
      ),
    );
    if (failedRequests > 0) {
      if (failedRequests === batches.length) throw firstFailure;
      const detail = firstFailure instanceof Error ? firstFailure.message : String(firstFailure);
      const host = globalThis as typeof globalThis & {
        console?: { warn?: (message: string) => void };
      };
      host.console?.warn?.(
        `[fast-jev-compaction] ${failedRequests}/${batches.length} Jev batch(es) failed; kept those calls verbatim: ${detail}`,
      );
    }
    for (const part of answered) {
      for (const [id, answer] of part.calls) answers.set(id, answer);
      for (const [id, answer] of part.texts) textAnswers.set(id, answer);
    }
  }

  const decisions = calls.map((call) =>
    decideCall(call, answers.get(call.id) ?? { keepCall: 1, keepResult: 1 }, resolved),
  );
  const textDecisions: TextDecision[] = blocks.map((block) =>
    decideText(block, textAnswers.get(block.id), resolved),
  );
  const kept = applyDecisions(
    applyTextDecisions(messages, blocks, textDecisions),
    decisions,
    calls,
    resolved.truncateHeadChars,
    resolved.salvageMaxChars,
  );
  return {
    messages: kept,
    decisions,
    textDecisions,
    stats: {
      messagesBefore: messages.length,
      messagesAfter: kept.length,
      charsBefore,
      charsAfter: kept.reduce((sum, message) => sum + messageChars(message), 0),
      calls: calls.length,
      kept: count(decisions, 'kept'),
      resultsDropped: count(decisions, 'result_dropped'),
      callsDropped: count(decisions, 'call_dropped'),
      pinned: count(decisions, 'pinned'),
      texts: blocks.length,
      textsRemoved: count(textDecisions, 'removed'),
      duplicatesRemoved: count(textDecisions, 'duplicate'),
      repliesAbridged: count(textDecisions, 'abridged'),
      stateTokens: fitted.tokens,
      stateStage: fitted.stage,
      requests: batches.length,
      failedRequests,
      ms: Date.now() - started,
    },
  };
}
