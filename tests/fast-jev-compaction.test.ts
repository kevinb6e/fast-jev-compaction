import { describe, expect, it, vi } from 'vitest';
import {
  applyDecisions,
  batchCalls,
  buildJevRequest,
  collectToolCalls,
  compact,
  compactMessages,
  decideCall,
  estimateTokens,
  fitState,
  hasKeepSignal,
  JevClient,
  parseJevResponse,
  reductionRatio,
  resolveOptions,
  safeCutEnd,
  safeCutStart,
  truncate,
  type HistoryToolCall,
  type JevAsker,
  type JevQuestions,
  type Message,
  type ToolCall,
} from '../src/index.js';

function message(role: Message['role'], text: string, extra: Partial<Message> = {}): Message {
  return { role, text, toolUses: [], ...extra };
}

function call(id: string, tool: string, input: Record<string, unknown>, text: string): Message {
  return message('assistant', '', { toolUses: [{ tool_use_id: id, tool, input, text }] });
}

function result(id: string, text: string, isError = false): Message {
  return message('user', '', { toolResults: [{ tool_use_id: id, text, isError }] });
}

const fileA = 'export const a = 1;\n'.repeat(50);
const fileB = 'export const b = 2;\n'.repeat(50);

function transcript(): Message[] {
  return [
    message('user', 'Never edit anything under src/generated. Fix the failing test.'),
    call('tool-1', 'Read', { file_path: 'src/a.ts' }, fileA),
    result('tool-1', fileA),
    message('assistant', 'a.ts looks fine; checking b.ts'),
    call('tool-2', 'Read', { file_path: 'src/b.ts' }, fileB),
    result('tool-2', fileB),
    call('tool-3', 'Bash', { command: 'npm test' }, 'FAIL b.test.ts'),
    result('tool-3', 'FAIL b.test.ts: expected 2 to be 3', true),
    message('assistant', 'The failure is in b.test.ts; fixing now.'),
    message('user', 'go ahead'),
  ];
}

type Seen = { state: unknown; questions: string[] };

/** A lone half of a surrogate pair: what the decision endpoint rejects. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function fakeJev(answer: (name: string) => number, seen: Seen[] = []): JevAsker {
  return {
    async ask(state, questions: JevQuestions) {
      seen.push({ state, questions: Object.keys(questions) });
      return {
        answers: Object.fromEntries(
          Object.keys(questions).map((key) => [key, { type: 'noul' as const, noul: answer(key) }]),
        ),
      };
    },
  };
}

const fit = {
  maxStateTokens: 25_000,
  preserveRecentMessages: 0,
  goal: 'fix the test',
  instructions: '',
};

describe('options', () => {
  it('fills in defaults and ignores non-finite values', () => {
    expect(resolveOptions()).toMatchObject({
      keepThreshold: 0.6,
      preserveRecentMessages: 6,
      maxStateTokens: 25_000,
      maxRequestTokens: 30_000,
      truncateHeadChars: 150,
      salvageMaxChars: 600,
    });
    expect(resolveOptions({
      keepThreshold: Number.NaN,
      preserveRecentMessages: 2.7,
      truncateHeadChars: -1.2,
    })).toMatchObject({
      keepThreshold: 0.6,
      preserveRecentMessages: 2,
      truncateHeadChars: 0,
    });
  });
});

describe('compaction instructions', () => {
  const goalOf = (options: Parameters<typeof resolveOptions>[0]): string =>
    fitState(transcript(), [], { ...resolveOptions(options), preserveRecentMessages: 0 }).state.goal;

  it('appends instructions after a configured goal', () => {
    expect(goalOf({ goal: 'Ship the parser', instructions: 'keep the auth work' })).toBe(
      'Ship the parser\n\nkeep the auth work',
    );
  });

  it('appends instructions after the goal inferred from the conversation', () => {
    const inferred = goalOf({});
    expect(inferred).toContain('Fix the failing test.');
    expect(goalOf({ instructions: 'keep the auth work' })).toBe(`${inferred}\n\nkeep the auth work`);
  });

  it('lets instructions stand alone when nothing else provides a goal', () => {
    const fitted = fitState([message('assistant', 'Working.')], [], {
      ...resolveOptions({ instructions: 'keep the auth work' }),
      preserveRecentMessages: 0,
    });
    expect(fitted.state.goal).toBe('keep the auth work');
  });

  it('ignores blank instructions and truncates oversized ones', () => {
    expect(goalOf({ goal: 'Ship it', instructions: '   \n  ' })).toBe('Ship it');
    const goal = goalOf({ goal: 'Ship it', instructions: 'keep '.repeat(200) });
    expect(goal.startsWith('Ship it\n\nkeep ')).toBe(true);
    expect(goal.length).toBeLessThan(520);
  });
});

describe('token estimate', () => {
  it('charges words, digits and symbols separately and never undercounts JSON badly', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('hello world')).toBe(2);
    expect(estimateTokens('internationalization')).toBe(4);
    expect(estimateTokens('12345678')).toBe(4);
    const json = JSON.stringify({ file_path: '/Users/x/src/a.ts', old_string: 'a = 1;', n: 42 });
    expect(estimateTokens(json)).toBeGreaterThanOrEqual(Math.ceil(json.length / 3));
  });

  /**
   * The estimator as it stood before dense runs were charged at a floor,
   * pinned here so the replacement can be proved never to estimate below it.
   */
  function previousEstimate(text: string): number {
    let tokens = 0;
    for (const [piece] of text.matchAll(/[A-Za-z]+|\d+|[^\sA-Za-z\d]/g)) {
      const first = piece.charCodeAt(0);
      if (first >= 48 && first <= 57) tokens += piece.length / 2;
      else if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
        tokens += 1 + Math.floor((piece.length - 1) / 6);
      } else tokens += 0.9;
    }
    return Math.ceil(tokens);
  }

  it('charges identifiers and blobs at least three characters per token', () => {
    const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const blob = 'c3RhcnQgdGhlIGNvbXBhY3Rpb24gZnJvbSB0aGUgaG9vayBhbmQga2VlcCBpdCBydW5uaW5n';
    const starved = 'bcdfghjklmnpqrstvwxyzbcdfghjk'; // no vowels, 21 distinct characters

    expect(estimateTokens(digest)).toBeGreaterThanOrEqual(Math.ceil(digest.length / 3));
    expect(estimateTokens(uuid)).toBeGreaterThanOrEqual(
      Math.ceil(uuid.replace(/-/g, '').length / 3),
    );
    expect(estimateTokens(blob)).toBeGreaterThanOrEqual(Math.ceil(blob.length / 3));
    expect(estimateTokens(starved)).toBeGreaterThanOrEqual(Math.ceil(starved.length / 3));
  });

  it('keeps prose and repeated filler on the word rate', () => {
    const prose =
      'The quick brown fox jumps over the lazy dog and reads the transcript again. '.repeat(3);
    expect(estimateTokens(prose)).toBe(previousEstimate(prose));
    expect(estimateTokens('x'.repeat(200))).toBe(34);
    expect(estimateTokens('estimateTokens')).toBe(3);
    expect(estimateTokens('utf8 base64')).toBeLessThan(6);
  });

  it('never estimates below the estimator it replaces', () => {
    const mixed = [
      'Fix the failing test in src/a.ts, then re-run the suite.',
      JSON.stringify({ tool_use_id: 'toolu_01A9c8f2e3d4', file_path: '/Users/x/src/module-0.ts', n: 42 }),
      'sha256=d41d8cd98f00b204e9800998ecf8427e',
      'c3RhcnQgdGhlIGNvbXBhY3Rpb24gZnJvbSB0aGUgaG9vayBhbmQga2VlcCBpdCBydW5uaW5n',
      'bcdfghjklmnpqrstvwxyzbcdfghjk',
      'line 1: ok\nline 2: ok\n'.repeat(10),
    ].join('\n');

    expect(estimateTokens(mixed)).toBeGreaterThanOrEqual(previousEstimate(mixed));
  });
});

describe('code-point safe cuts', () => {
  it('leaves a cut that already falls between two code points', () => {
    expect(safeCutEnd('abcd', 2)).toBe(2);
    expect(safeCutEnd('abcd', 0)).toBe(0);
    expect(safeCutStart('abcd', 2)).toBe(2);
  });

  it('moves a cut out of a surrogate pair', () => {
    const text = 'ab🎯cd'; // a b high low c d
    expect(safeCutEnd(text, 3)).toBe(2);
    expect(safeCutStart(text, 3)).toBe(2);
  });
});

describe('tool call collection', () => {
  it('pairs each tool call with its result and pins recent ones', () => {
    const calls = collectToolCalls(transcript(), 3);
    expect(calls.map((c) => [c.id, c.tool, c.callIndex, c.resultIndex, c.pinned])).toEqual([
      ['t1', 'Read', 1, 2, false],
      ['t2', 'Read', 4, 5, false],
      ['t3', 'Bash', 6, 7, true],
    ]);
    expect(calls[2]?.isError).toBe(true);
    expect(calls[0]?.resultChars).toBe(fileA.length);
  });

  it('ignores calls without a result', () => {
    expect(collectToolCalls([message('user', 'hi'), call('x', 'Read', {}, '')], 0)).toHaveLength(0);
  });
});

describe('surrogate-safe truncation', () => {
  it('keeps a text fitted into the state off a surrogate pair', () => {
    const head = 'a'.repeat(398);
    expect(truncate(`${head}🎯${'b'.repeat(10)}`, 400)).toBe(`${head}…`);
    expect(truncate(`${'a'.repeat(400)}🎯${'b'.repeat(10)}`, 400)).toBe(`${'a'.repeat(399)}…`);
  });

  it('keeps a truncated dropped result off a surrogate pair and counts what it removed', () => {
    const messages = transcript();
    const head = 'x'.repeat(299);
    const text = `${head}🎯${'y'.repeat(2000)}`;
    messages[2]!.toolResults![0]!.text = text;
    const calls = collectToolCalls(messages, 0);
    const decisions = [decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 })];

    const kept = applyDecisions(messages, decisions, calls, 300);
    const truncated = kept[2]?.toolResults?.[0]?.text ?? '';

    expect(truncated).toBe(
      `${head}\n[fast-jev-compaction truncated ${text.length - head.length} chars of this tool result; re-run the tool if needed]`,
    );
    expect(LONE_SURROGATE.test(truncated)).toBe(false);
    const counted = Number(/truncated (\d+) chars/.exec(truncated)?.[1]);
    expect(head.length + counted).toBe(text.length);

    const aligned = transcript();
    aligned[2]!.toolResults![0]!.text = `${'x'.repeat(300)}🎯${'y'.repeat(2000)}`;
    const plain = applyDecisions(aligned, decisions, calls, 300);
    expect(plain[2]?.toolResults?.[0]?.text).toMatch(new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 2002 chars`));
  });

  it('abridges around surrogate pairs and reports the characters it omitted', () => {
    const text = `${'a'.repeat(399)}🎯${'b'.repeat(3000)}🚀${'c'.repeat(149)}`;
    const messages = [
      message('user', 'start'),
      message('assistant', text),
      message('user', `2 ${'lorem ipsum '.repeat(300)}`),
      message('assistant', `3 ${'lorem ipsum '.repeat(300)}`),
      message('user', 'latest'),
    ];

    const abridged = fitState(messages, [], { ...fit, maxStateTokens: 1800, preserveRecentMessages: 1 });
    expect(abridged.stage).toBe('texts abridged');
    const kept = abridged.state.history[1]?.text ?? '';
    expect(kept).toBe(`${'a'.repeat(399)}\n[… 3002 chars omitted …]\n🚀${'c'.repeat(149)}`);
    expect(LONE_SURROGATE.test(kept)).toBe(false);
    expect(JSON.stringify(abridged.state)).not.toMatch(/\\ud[89abcdef][0-9a-f]{2}/i);
  });
});

describe('state fitting', () => {
  it('sends the whole history with tool results replaced by a note', () => {
    const messages = transcript();
    const { state, stage } = fitState(messages, collectToolCalls(messages, 0), fit);
    expect(stage).toBe('full');
    const json = JSON.stringify(state);
    expect(json).not.toContain('export const a = 1;');
    expect(json).toContain('Never edit anything under src/generated');
    expect(json).toContain('go ahead');
    expect(state.history.map((entry) => entry.i)).toEqual([0, 1, 3, 4, 6, 8, 9]);
    expect(state.history[1]?.tool_calls?.[0]).toMatchObject({
      id: 't1',
      tool: 'Read',
      result: `ok, ${fileA.length} chars (omitted)`,
    });
    expect((state.history[4]?.tool_calls?.[0] as HistoryToolCall).result).toMatch(/^error, /);
  });

  it('defaults the goal to the latest user prompts', () => {
    const { state } = fitState(transcript(), [], { ...fit, goal: '' });
    expect(state.goal).toContain('Fix the failing test');
    expect(state.goal).toContain('go ahead');
  });

  it('truncates tool inputs before touching message text', () => {
    const messages = [
      message('user', 'start'),
      call('w', 'Write', { file_path: 'x.ts', content: 'x'.repeat(5000) }, 'ok'),
      result('w', 'ok'),
      message('assistant', 'written'),
    ];
    const { state, stage, tokens } = fitState(messages, collectToolCalls(messages, 0), {
      ...fit,
      maxStateTokens: 300,
    });
    expect(stage).toBe('inputs<=200');
    expect(tokens).toBeLessThanOrEqual(300);
    expect(state.history[0]?.text).toBe('start');
    expect((state.history[1]?.tool_calls?.[0] as HistoryToolCall).input.length).toBeLessThanOrEqual(200);
  });

  it('shrinks old tool calls to one line each when nothing else is left to cut', () => {
    const messages = [message('user', 'start')];
    for (let i = 0; i < 40; i += 1) {
      messages.push(call(`c${i}`, 'Read', { file_path: `/repo/src/module-${i}.ts` }, 'x'), result(`c${i}`, 'x'));
    }
    messages.push(message('assistant', 'done'));
    const calls = collectToolCalls(messages, 1);
    const full = fitState(messages, calls, { ...fit, preserveRecentMessages: 1 });
    const compacted = fitState(messages, calls, {
      ...fit,
      preserveRecentMessages: 1,
      maxStateTokens: Math.floor(full.tokens * 0.8),
    });
    expect(compacted.stage).toBe('old calls compacted');
    expect(compacted.tokens).toBeLessThanOrEqual(Math.floor(full.tokens * 0.8));
    expect(compacted.tokens).toBeGreaterThanOrEqual(estimateTokens(JSON.stringify(compacted.state)));
    expect(compacted.state.history[1]?.tool_calls?.[0]).toBe(
      't1 Read file_path=/repo/src/module-0.ts → ok 1ch',
    );
    expect(compacted.state.history.at(-1)?.text).toBe('done');

    const merged = fitState(messages, calls, {
      ...fit,
      preserveRecentMessages: 1,
      maxStateTokens: Math.floor(full.tokens * 0.45),
    });
    expect(merged.stage).toBe('old calls merged');
    expect(merged.tokens).toBeLessThanOrEqual(Math.floor(full.tokens * 0.45));
    expect(merged.state.history).toHaveLength(3);
    expect(merged.state.history[1]?.tool_calls).toHaveLength(40);
    expect(merged.state.history[1]?.tool_calls?.[39]).toMatch(/^t40 Read /);
    expect(merged.state.history[0]?.text).toBe('start');
    expect(merged.state.history[2]?.text).toBe('done');
  });

  it('abridges long texts oldest-first and collapses old messages last', () => {
    const long = (n: number) => `${n} ` + 'lorem ipsum '.repeat(300);
    const messages = [
      message('user', long(0)),
      message('assistant', long(1)),
      message('user', long(2)),
      message('assistant', long(3)),
      message('user', 'latest'),
    ];
    const abridged = fitState(messages, [], { ...fit, maxStateTokens: 1800, preserveRecentMessages: 1 });
    expect(abridged.stage).toBe('texts abridged');
    expect(abridged.tokens).toBeLessThanOrEqual(1800);
    expect(abridged.state.history[1]?.text).toContain('chars omitted');
    expect(abridged.state.history[0]?.text).toBe(long(0));
    expect(abridged.state.history[4]?.text).toBe('latest');

    const collapsed = fitState(messages, [], { ...fit, maxStateTokens: 420, preserveRecentMessages: 1 });
    expect(collapsed.stage).toBe('old messages collapsed');
    expect(collapsed.tokens).toBeLessThanOrEqual(420);
    expect(collapsed.state.history[1]?.text).toMatch(/^\[… \d+ chars omitted …\]$/);
    expect(collapsed.state.history[0]?.text).toContain('lorem');
    expect(collapsed.state.history[4]?.text).toBe('latest');
  });

  it('throws when the history cannot be fitted', () => {
    const messages = [message('user', 'a'.repeat(2000)), message('assistant', 'b')];
    expect(() => fitState(messages, [], { ...fit, maxStateTokens: 50 })).toThrow(/too large/);
  });
});

describe('question batching', () => {
  const calls: ToolCall[] = Array.from({ length: 10 }, (_, i) => ({
    id: `t${i + 1}`,
    tool_use_id: `tool-${i + 1}`,
    tool: 'Read',
    input: {},
    callIndex: i * 2 + 1,
    resultIndex: i * 2 + 2,
    resultChars: 100,
    isError: false,
    pinned: false,
  }));
  const options = { maxRequestTokens: 30_000 };

  it('puts everything in one request when it fits', () => {
    expect(batchCalls(calls, 1000, options)).toHaveLength(1);
  });

  it('splits questions across requests when the state leaves little room', () => {
    const batches = batchCalls(calls, 29_600, options);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().map((c) => c.id)).toEqual(calls.map((c) => c.id));
  });

  it('charges state per question when the model bills it that way', () => {
    const batches = batchCalls(calls, 1_000, { ...options, stateCostPerQuestion: 5_000 });
    expect(batches.length).toBe(5);
    expect(batches.flat().map((c) => c.id)).toEqual(calls.map((c) => c.id));
  });

  it('throws when a single question does not fit', () => {
    expect(() => batchCalls(calls, 29_990, options)).toThrow(/no room/);
  });

  it('never asks more questions in one request than Jev accepts', () => {
    const many: ToolCall[] = Array.from({ length: 200 }, (_, i) => ({
      ...calls[0]!,
      id: `t${i + 1}`,
      tool_use_id: `tool-${i + 1}`,
    }));
    const batches = batchCalls(many, 1000, options);
    expect(batches.flat()).toHaveLength(200);
    for (const batch of batches) expect(batch.length * 2).toBeLessThanOrEqual(128);
  });

  it('splits batches so the repeated state stays under the expanded-token limit', () => {
    const many: ToolCall[] = Array.from({ length: 64 }, (_, i) => ({
      ...calls[0]!,
      id: `t${i + 1}`,
      tool_use_id: `tool-${i + 1}`,
    }));
    const batches = batchCalls(many, 83_756, {
      maxRequestTokens: 130_000,
      maxExpandedTokens: 3_500_000,
    });
    expect(batches.flat()).toHaveLength(64);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(20);
  });
});

describe('decisions', () => {
  const options = { keepThreshold: 0.5 };
  const unpinned = { id: 't1', tool: 'Read', pinned: false };

  it('keeps, drops the result, or drops the call based on the keep probabilities', () => {
    expect(decideCall(unpinned, { keepCall: 0.9, keepResult: 0.7 }, options).action).toBe('keep');
    expect(decideCall(unpinned, { keepCall: 0.9, keepResult: 0.2 }, options).action).toBe('drop_result');
    expect(decideCall(unpinned, { keepCall: 0.1, keepResult: 0.2 }, options).action).toBe('drop_call');
    expect(decideCall({ ...unpinned, pinned: true }, { keepCall: 0, keepResult: 0 }, options)).toMatchObject({
      action: 'keep',
      reason: 'pinned',
    });
  });

  it('removes dropped calls and truncates dropped results', () => {
    const messages = transcript();
    messages[4]!.toolUses[0]!.text = 'x'.repeat(2000);
    messages[5]!.toolResults![0]!.text = 'x'.repeat(2000);
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.1, keepResult: 0.1 }, options),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.1 }, options),
      decideCall(calls[2]!, { keepCall: 0.9, keepResult: 0.9 }, options),
    ];
    const kept = applyDecisions(messages, decisions, calls, 300);

    expect(kept.map((m) => m.text || m.toolUses[0]?.tool_use_id || m.toolResults?.[0]?.tool_use_id)).toEqual([
      'Never edit anything under src/generated. Fix the failing test.',
      'a.ts looks fine; checking b.ts',
      'tool-2',
      'tool-2',
      'tool-3',
      'tool-3',
      'The failure is in b.test.ts; fixing now.',
      'go ahead',
    ]);
    expect(kept[0]).toBe(messages[0]);
    expect(kept[2]).not.toBe(messages[4]);
    expect(kept[2]?.toolUses[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(kept[3]?.toolResults?.[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(kept[2]).not.toBe(messages[4]);
    expect(kept[3]).not.toBe(messages[5]);
    expect(kept[4]).toBe(messages[6]);
    expect(kept[5]?.toolResults?.[0]?.text).toContain('expected 2 to be 3');

    const shortMessages = transcript();
    shortMessages[4]!.toolUses[0]!.text = 'y'.repeat(100);
    shortMessages[5]!.toolResults![0]!.text = 'y'.repeat(100);
    const shortKept = applyDecisions(shortMessages, decisions, calls, 300);
    expect(shortKept[2]).toBe(shortMessages[4]);
    expect(shortKept[3]).toBe(shortMessages[5]);
  });

  it('honours truncateHeadChars, including a zero head', () => {
    const messages = transcript();
    const calls = collectToolCalls(messages, 0);
    const decisions = [decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 })];
    const original = messages[2]!.toolResults![0]!.text;
    const total = original.length;

    const kept = applyDecisions(messages, decisions, calls, 50);
    expect(kept[2]?.toolResults?.[0]?.text).toBe(
      `${original.slice(0, 50)}\n[fast-jev-compaction truncated ${total - 50} chars of this tool result; re-run the tool if needed]`,
    );
    expect(kept[1]?.toolUses[0]?.text).toBe(kept[2]?.toolResults?.[0]?.text);

    const noHead = applyDecisions(messages, decisions, calls, 0);
    expect(noHead[2]?.toolResults?.[0]?.text).toBe(
      `[fast-jev-compaction truncated ${total} chars of this tool result; re-run the tool if needed]`,
    );
  });
});

describe('keep signal', () => {
  const options = { keepThreshold: 0.5 };

  it('reports a signal for every run in which something survived', () => {
    const calls = collectToolCalls(transcript(), 3);
    const dropped = (call: ToolCall) => decideCall(call, { keepCall: 0.1, keepResult: 0.1 }, options);
    const kept = (call: ToolCall) => decideCall(call, { keepCall: 0.9, keepResult: 0.9 }, options);
    const noted = (call: ToolCall) => decideCall(call, { keepCall: 0.9, keepResult: 0.1 }, options);
    const signal = (decisions: ReturnType<typeof dropped>[]) => hasKeepSignal({ decisions });

    expect(signal(calls.map(dropped))).toBe(false);
    expect(signal([dropped(calls[0]!), kept(calls[1]!)])).toBe(true);
    expect(signal([dropped(calls[0]!), noted(calls[1]!)])).toBe(true);
    expect(signal([])).toBe(true);
    expect(signal([kept(calls[2]!)])).toBe(true);
    // An empty `judged` set means nothing was dropped, so applying the result is
    // a no-op — there is no evidence-free prune to guard against.
    expect(signal(calls.filter(() => false))).toBe(true);
  });

  it('reads a real compaction that dropped every call', async () => {
    const allDropped = await compact(transcript(), fakeJev(() => 0.1), {
      ...resolveOptions(),
      preserveRecentMessages: 0,
    });
    expect(allDropped.decisions.map((decision) => decision.action)).toEqual([
      'drop_call',
      'drop_call',
      'drop_call',
    ]);
    expect(hasKeepSignal(allDropped)).toBe(false);

    const someKept = await compact(transcript(), fakeJev(() => 0.9), {
      ...resolveOptions(),
      preserveRecentMessages: 0,
    });
    expect(hasKeepSignal(someKept)).toBe(true);
  });
});

describe('compact', () => {
  it('resends the full state with every batch and merges the answers', async () => {
    const seen: Seen[] = [];
    const messages = transcript();
    const stateTokens = fitState(messages, collectToolCalls(messages, 1), {
      ...fit,
      goal: '',
      preserveRecentMessages: 1,
    }).tokens;
    const output = await compact(
      messages,
      fakeJev((name) => (name.startsWith('call_') ? 0.9 : 0.1), seen),
      { preserveRecentMessages: 1, maxRequestTokens: stateTokens + 150 },
    );

    expect(output.stats.requests).toBe(seen.length);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.flatMap((r) => r.questions).sort()).toEqual([
      'call_t1',
      'call_t2',
      'call_t3',
      'result_t1',
      'result_t2',
      'result_t3',
    ]);
    expect(new Set(seen.map((r) => JSON.stringify(r.state))).size).toBe(1);
    expect(output.decisions.map((d) => d.action)).toEqual(['drop_result', 'drop_result', 'drop_result']);
    expect(output.messages).toHaveLength(messages.length);
    expect(output.stats).toMatchObject({ resultsDropped: 3, kept: 0, callsDropped: 0, pinned: 0 });
    expect(reductionRatio(output)).toBeGreaterThan(0);
  });

  it('keeps everything without calling Jev when no tool call is a candidate', async () => {
    const seen: Seen[] = [];
    const messages = [message('user', 'hello'), message('assistant', 'hi')];
    const output = await compact(messages, fakeJev(() => 0, seen));
    expect(seen).toHaveLength(0);
    expect(output.stats).toMatchObject({ requests: 0, stateStage: '', calls: 0 });
    expect(output.messages).toEqual(messages);
  });

  it('reports a tiny reduction when Jev wants everything kept', async () => {
    const output = await compact(transcript(), fakeJev(() => 0.95), { preserveRecentMessages: 1 });
    expect(output.decisions.every((d) => d.action === 'keep')).toBe(true);
    expect(reductionRatio(output)).toBe(0);
  });

  it('rejects malformed answers', async () => {
    const broken: JevAsker = {
      ask: async () => ({ answers: { call_t1: { noul: 0.5 } } }),
    };
    await expect(compact(transcript(), broken, { preserveRecentMessages: 1 })).rejects.toThrow(
      /Invalid Jev answer/,
    );
  });
});

describe('HTTP client', () => {
  it('builds a System One request', () => {
    const request = buildJevRequest({ apiKey: 'k' }, { a: 1 }, {
      q: { type: 'noul', instructions: 'x' },
    });
    expect(request.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(request.headers.authorization).toBe('Bearer k');
    expect(JSON.parse(request.body)).toEqual({
      model: 'jev-latest',
      state: { a: 1 },
      questions: { q: { type: 'noul', instructions: 'x' } },
    });
  });

  it('rejects failed and malformed responses', () => {
    expect(() => parseJevResponse(500, false, 'boom')).toThrow(/500/);
    expect(() => parseJevResponse(200, true, 'not json')).toThrow(/malformed/);
    expect(() => parseJevResponse(200, true, '{}')).toThrow(/missing answers/);
    expect(parseJevResponse(200, true, '{"answers":{}}')).toEqual({ answers: {} });
  });

  it('asks over fetch and refuses to run without a key', async () => {
    const bodies: string[] = [];
    const client = new JevClient({
      apiKey: 'k',
      model: 'jev-test',
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return new Response(JSON.stringify({ answers: { q: { noul: 0.4 } } }), { status: 200 });
      }) as typeof fetch,
    });
    const response = await client.ask('state', { q: { type: 'noul', instructions: 'x' } });
    expect(response.answers.q).toEqual({ noul: 0.4 });
    expect(JSON.parse(bodies[0]!).model).toBe('jev-test');

    // Pin the provider so the assertion does not depend on the ambient
    // FAST_JEV_* environment (a FAST_JEV_PROVIDER=opencode would change the name).
    const keyless = new JevClient({ apiKey: '', provider: 'typesafe' });
    await expect(keyless.ask('s', {})).rejects.toThrow(/TYPESAFE_API_KEY/);
    await expect(
      compactMessages(transcript(), { apiKey: '', provider: 'typesafe', preserveRecentMessages: 1 }),
    ).rejects.toThrow(/TYPESAFE_API_KEY/);
  });

  it('retries a 429 with backoff and returns the later success', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = (async () => {
        calls += 1;
        if (calls === 1) return new Response('{"error":"Rate limit exceeded"}', { status: 429 });
        return new Response(JSON.stringify({ answers: { q: { noul: 0.4 } } }), { status: 200 });
      }) as typeof fetch;
      const promise = new JevClient({ apiKey: 'k', fetch: fetcher }).ask('state', {
        q: { type: 'noul', instructions: 'x' },
      });
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ answers: { q: { noul: 0.4 } } });
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after three 429 responses', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = (async () => {
        calls += 1;
        return new Response('{"error":"Rate limit exceeded"}', { status: 429 });
      }) as typeof fetch;
      const promise = new JevClient({ apiKey: 'k', fetch: fetcher }).ask('state', {
        q: { type: 'noul', instructions: 'x' },
      });
      const assertion = expect(promise).rejects.toThrow(/429/);
      await vi.runAllTimersAsync();
      await assertion;
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps concurrent requests per client', async () => {
    let active = 0;
    let maxActive = 0;
    const fetcher = (async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return new Response(JSON.stringify({ answers: {} }), { status: 200 });
    }) as typeof fetch;
    const client = new JevClient({ apiKey: 'k', fetch: fetcher });
    const questions = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`q${i}`, { type: 'noul', instructions: 'x' }]),
    );
    const promises = Array.from({ length: 12 }, () => client.ask('state', questions));
    await Promise.all(promises);
    expect(maxActive).toBe(2);
  });

  it('waits a full window after a 429 without Retry-After', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const delays: number[] = [];
      const fetcher = (async () => {
        calls += 1;
        return new Response('{"error":"Rate limit exceeded"}', { status: 429 });
      }) as typeof fetch;
      const schedule = vi.spyOn(globalThis, 'setTimeout');
      const promise = new JevClient({
        apiKey: 'k',
        fetch: fetcher,
        env: { FAST_JEV_RATE_LIMIT_COOLDOWN_MS: '61000' },
      }).ask('state', { q: { type: 'noul', instructions: 'x' } });
      const assertion = expect(promise).rejects.toThrow(/429/);
      await vi.runAllTimersAsync();
      await assertion;
      delays.push(...schedule.mock.calls.map(([, ms]) => Number(ms)));
      expect(calls).toBe(3);
      expect(delays.filter((ms) => ms >= 60_000).length).toBeGreaterThanOrEqual(2);
      schedule.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours a long Retry-After header', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = (async () => {
        calls += 1;
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '120' },
        });
      }) as typeof fetch;
      const schedule = vi.spyOn(globalThis, 'setTimeout');
      const promise = new JevClient({ apiKey: 'k', fetch: fetcher }).ask('state', {
        q: { type: 'noul', instructions: 'x' },
      });
      const assertion = expect(promise).rejects.toThrow(/429/);
      await vi.runAllTimersAsync();
      await assertion;
      expect(schedule.mock.calls.some(([, ms]) => Number(ms) >= 120_000)).toBe(true);
      schedule.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('client endpoint from the environment', () => {
  it('sends to the endpoint the environment names when no baseUrl is given', async () => {
    // The README's Endpoint rule lists JEV_BASE_URL and TYPESAFE_BASE_URL for
    // every host; the client resolves the provider and key from `env`, so the
    // endpoint has to come from the same place.
    const urls: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return { status: 200, ok: true, text: async () => JSON.stringify({ answers: {} }) };
    }) as unknown as typeof fetch;
    const full = new JevClient({
      apiKey: 'k',
      env: { JEV_BASE_URL: 'https://jev.local/systemone' },
      fetch: fetcher,
    });
    await full.ask('s', {});
    expect(urls[0]).toBe('https://jev.local/systemone');

    const host = new JevClient({
      apiKey: 'k',
      env: { TYPESAFE_BASE_URL: 'https://engine.local' },
      fetch: fetcher,
    });
    await host.ask('s', {});
    expect(urls[1]).toBe('https://engine.local/v1/systemone');

    // An explicit baseUrl still wins over the environment.
    const explicit = new JevClient({
      apiKey: 'k',
      baseUrl: 'https://explicit.local',
      env: { JEV_BASE_URL: 'https://jev.local/systemone' },
      fetch: fetcher,
    });
    await explicit.ask('s', {});
    expect(urls[2]).toBe('https://explicit.local');
  });

  it('keeps the OpenRouter route when only TYPESAFE_BASE_URL is set', async () => {
    // The key must meet its own route: an env host for TypeSafe cannot pull an
    // OpenRouter request off OpenRouter.
    const urls: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return { status: 200, ok: true, text: async () => JSON.stringify({ answers: {} }) };
    }) as unknown as typeof fetch;
    const client = new JevClient({
      env: { OPENROUTER_API_KEY: 'sk-or-v1-abc', TYPESAFE_BASE_URL: 'https://engine.local' },
      fetch: fetcher,
    });
    await client.ask('s', {});
    expect(urls[0]).toBe('https://openrouter.ai/api/v1/systemone');
  });

  it('takes the model from FAST_JEV_MODEL, and the explicit option wins over it', async () => {
    // The library is the one surface whose model cannot be switched from the
    // environment today, although omp and the OpenCode adapter both read it.
    const bodies: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: { body?: BodyInit | null }) => {
      bodies.push(String(init?.body));
      return { status: 200, ok: true, text: async () => JSON.stringify({ answers: {} }) };
    }) as unknown as typeof fetch;
    await new JevClient({
      env: { FAST_JEV_PROVIDER: 'opencode', FAST_JEV_MODEL: 'typesafe/jev-1.13', OPENCODE_API_KEY: 'oc' },
      fetch: fetcher,
    }).ask('s', {});
    expect(JSON.parse(bodies[0]!).model).toBe('typesafe/jev-1.13');

    await new JevClient({
      apiKey: 'k',
      model: 'jev-option',
      env: { FAST_JEV_MODEL: 'jev-env' },
      fetch: fetcher,
    }).ask('s', {});
    expect(JSON.parse(bodies[1]!).model).toBe('jev-option');
  });
});

describe('keyless endpoints', () => {
  it('sends no authorization header without a key and only requires one for keyed providers', async () => {
    const request = buildJevRequest({ apiKey: '', baseUrl: 'https://opencode.ai/zen/v1/systemone', model: 'jev-1.13-free' }, 's', {});
    expect(request.headers).toEqual({ 'content-type': 'application/json' });
    expect(buildJevRequest({ apiKey: 'k' }, 's', {}).headers.authorization).toBe('Bearer k');
    const seen: string[] = [];
    const fetcher = (async (url: string | URL | Request, init?: { headers?: Record<string, string> }) => {
      seen.push(`${String(url)} ${Object.keys(init?.headers ?? {}).sort().join(',')}`);
      return { status: 200, ok: true, text: async () => JSON.stringify({ answers: {} }) };
    }) as unknown as typeof fetch;
    const zen = new JevClient({ apiKey: '', baseUrl: 'https://opencode.ai/zen/v1/systemone', fetch: fetcher });
    await expect(zen.ask('s', {})).resolves.toEqual({ answers: {} });
    expect(seen).toEqual(['https://opencode.ai/zen/v1/systemone content-type']);
    await expect(new JevClient({ apiKey: '', fetch: fetcher }).ask('s', {})).rejects.toThrow(/TYPESAFE_API_KEY/);
    await expect(new JevClient({ apiKey: '', provider: 'openrouter', fetch: fetcher }).ask('s', {})).rejects.toThrow(/OPENROUTER_API_KEY/);
  });
});

describe('partial request failures', () => {
  function batchedTranscript(): Message[] {
    const messages: Message[] = [message('user', 'goal')];
    for (let i = 1; i <= 4; i += 1) {
      messages.push(call(`c${i}`, 'Read', { file: `f${i}` }, `call ${i}`));
      messages.push(result(`c${i}`, `result ${i}`));
      messages.push(message('assistant', `step ${i}`));
    }
    return messages;
  }

  const options = {
    maxRequestTokens: 400,
    maxStateTokens: 240,
    stateCostPerQuestion: 10,
    preserveRecentMessages: 0,
  };

  it('keeps answers from the batches that succeeded', async () => {
    let asks = 0;
    const asker: JevAsker = {
      ask: async (_state, questions) => {
        asks += 1;
        if (asks === 1) throw new Error('429 rate limit');
        return {
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.9 }]),
          ),
        } as never;
      },
    };
    const result = await compact(batchedTranscript(), asker, options);
    expect(asks).toBeGreaterThan(1);
    expect(result.stats.failedRequests).toBe(1);
    expect(result.stats.requests).toBe(asks);
  });

  it('throws when every batch fails', async () => {
    const asker: JevAsker = {
      ask: async () => {
        throw new Error('all batches down');
      },
    };
    await expect(compact(batchedTranscript(), asker, options)).rejects.toThrow(/all batches down/);
  });
});
