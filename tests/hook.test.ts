import { describe, expect, it, vi } from 'vitest';
import {
  compactSession,
  decisionLog,
  decisionLogLines,
  describeProvider,
  getCredentials,
  hookFallbackReason,
  logMeasurement,
  measurementOf,
  readEnvConfig,
  register,
  resolveHookConfig,
  summarize,
  toSessionMessages,
  type HookConfig,
} from '../hooks/fast-jev.ts';
import {
  applyDecisions,
  collectToolCalls,
  decideCall,
  endpointHost,
  ENDPOINT_ENV_KEYS,
  MODEL_ENV_KEY,
  PROVIDER_ENV_KEYS,
  PROVIDER_OVERRIDE_ENV_KEY,
  type Message,
} from '../src/index.js';

type SessionMessage = Message & { handle?: string };

function message(role: Message['role'], text: string, extra: Partial<SessionMessage> = {}): SessionMessage {
  return { role, text, toolUses: [], ...extra };
}

function call(id: string, tool: string, input: Record<string, unknown>, text: string): SessionMessage {
  return message('assistant', '', {
    toolUses: [{ tool_use_id: id, tool, input, text }],
    handle: `h-${id}`,
  });
}

function result(id: string, text: string, isError = false): SessionMessage {
  return message('user', '', { toolResults: [{ tool_use_id: id, text, isError }], handle: `r-${id}` });
}

const fileA = 'export const a = 1;\n'.repeat(50);

function transcript(): SessionMessage[] {
  return [
    message('user', 'Fix the failing test.', { handle: 'h-0' }),
    call('tool-1', 'Read', { file_path: 'src/a.ts' }, fileA),
    result('tool-1', fileA),
    call('tool-2', 'Bash', { command: 'npm test' }, 'FAIL'),
    result('tool-2', 'FAIL b.test.ts: expected 2 to be 3', true),
    message('assistant', 'Fixing now.', { handle: 'h-5' }),
    message('user', 'go ahead', { handle: 'h-6' }),
  ];
}

function jevFetch(answer: (name: string) => number, bodies: string[] = []) {
  return async (_url: string, init?: { body?: string }) => {
    bodies.push(init?.body ?? '');
    const { questions } = JSON.parse(init?.body ?? '{}') as { questions: Record<string, unknown> };
    const answers = Object.fromEntries(
      Object.keys(questions).map((key) => [key, { type: 'noul', noul: answer(key) }]),
    );
    return { status: 200, ok: true, text: JSON.stringify({ answers }) };
  };
}

describe('getCredentials', () => {
  const host = (asked: string[], values: Record<string, string> = {}) => ({
    env: {
      get: async (name: string) => {
        asked.push(name);
        return values[name];
      },
    },
    settings: { read: async () => ({ env: {} }) },
  });
  const config = { model: 'jev-latest', compactAtPercent: 60, minReductionRatio: 0.25 };

  /**
   * `$.env.get` refuses a computed name, so the hook spells each variable out
   * instead of looping over the maps. This pins the two together: a variable
   * added to a map without a literal call fails here.
   */
  it('reads exactly the variables the maps name', async () => {
    const asked: string[] = [];
    await getCredentials(host(asked) as never, config);
    // OpenCode Console and Zen share one key variable, which is read once.
    const named = [
      ...Object.values(PROVIDER_ENV_KEYS),
      ...Object.values(ENDPOINT_ENV_KEYS),
      MODEL_ENV_KEY,
      PROVIDER_OVERRIDE_ENV_KEY,
    ];
    expect([...asked].sort()).toEqual([...new Set(named)].sort());
  });

  it('picks OpenRouter from a key in either variable, given no other setting', async () => {
    const asked: string[] = [];
    const credentials = await getCredentials(
      host(asked, { OPENROUTER_API_KEY: 'sk-or-v1-abc' }) as never,
      config,
    );
    expect(credentials).toEqual({ apiKey: 'sk-or-v1-abc', provider: 'openrouter' });
  });

  it('returns the provider with no key rather than throwing', async () => {
    expect(await getCredentials(host([]) as never, config)).toEqual({ provider: 'typesafe' });
  });

  it('takes the provider from FAST_JEV_PROVIDER when no key pins one', async () => {
    expect(
      await getCredentials(host([], { FAST_JEV_PROVIDER: 'opencode' }) as never, config),
    ).toEqual({ provider: 'opencode' });
  });

  it('lets the provider option win over FAST_JEV_PROVIDER', async () => {
    const asked: string[] = [];
    const credentials = await getCredentials(
      host(asked, { FAST_JEV_PROVIDER: 'openrouter' }) as never,
      { ...config, provider: 'opencode' },
    );
    expect(credentials).toEqual({ provider: 'opencode' });
  });

  it('takes the override over a set TYPESAFE_API_KEY, keeping the override key', async () => {
    const credentials = await getCredentials(
      host([], {
        FAST_JEV_PROVIDER: 'opencode',
        TYPESAFE_API_KEY: 'ts-key',
        OPENCODE_API_KEY: 'oc-key',
      }) as never,
      config,
    );
    expect(credentials).toEqual({ apiKey: 'oc-key', provider: 'opencode' });
  });

  it('ignores an override no provider name matches', async () => {
    const credentials = await getCredentials(
      host([], { FAST_JEV_PROVIDER: 'openai', OPENROUTER_API_KEY: 'sk-or-v1-abc' }) as never,
      config,
    );
    expect(credentials).toEqual({ apiKey: 'sk-or-v1-abc', provider: 'openrouter' });
  });
});

describe('hook config', () => {
  it('reads userConfig values and falls back to defaults', () => {
    expect(resolveHookConfig({})).toEqual({
      compactAtPercent: 60,
      minReductionRatio: 0.45,
      requireKeepSignal: false,
      measureNativeSummary: false,
      logDecisions: false,
    });
    expect(
      resolveHookConfig({ apiKey: 'k', keepThreshold: 0.3, maxStateTokens: 1000, model: 'jev-x', goal: 'g', compactAtPercent: 'no' }),
    ).toEqual({
      apiKey: 'k',
      keepThreshold: 0.3,
      maxStateTokens: 1000,
      model: 'jev-x',
      goal: 'g',
      compactAtPercent: 60,
      minReductionRatio: 0.45,
      requireKeepSignal: false,
      measureNativeSummary: false,
      logDecisions: false,
    });
  });

  it('passes the text thresholds through to the compaction options', () => {
    expect(resolveHookConfig({ injectedMinChars: 0, replyMinChars: 500 })).toMatchObject({
      injectedMinChars: 0,
      replyMinChars: 500,
    });
  });
});

describe('compaction instructions', () => {
  it('carries the host instructions into the state goal', async () => {
    const bodies: string[] = [];
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), apiKey: 'k' };
    await compactSession(
      transcript(),
      { ...config, instructions: 'keep the auth work' },
      jevFetch(() => 0.9, bodies),
    );
    const { state } = JSON.parse(bodies[0]!) as { state: { goal: string } };
    expect(state.goal).toContain('keep the auth work');
  });
});

describe('endpoint from the environment', () => {
  const base = resolveHookConfig({ preserveRecentMessages: 1 });
  const host = (values: Record<string, string>) => ({
    env: { get: async (name: string) => values[name] },
    settings: { read: async () => ({ env: {} }) },
  });

  it('resolves the endpoint from the engine environment, then the settings block', async () => {
    const engine = await getCredentials(
      host({ TYPESAFE_BASE_URL: 'https://engine.local' }) as never,
      base,
    );
    expect(engine.baseUrl).toBe('https://engine.local/v1/systemone');

    const settings = await getCredentials(
      {
        env: { get: async () => undefined },
        settings: { read: async () => ({ env: { JEV_BASE_URL: 'https://jev.local' } }) },
      } as never,
      base,
    );
    expect(settings.baseUrl).toBe('https://jev.local');
  });

  it('lets a configured baseUrl win over the environment', async () => {
    const credentials = await getCredentials(
      host({ TYPESAFE_BASE_URL: 'https://engine.local' }) as never,
      { ...base, baseUrl: 'https://configured.local' },
    );
    expect(credentials.baseUrl).toBe('https://configured.local');
  });

  it('takes the model from FAST_JEV_MODEL, engine environment first', async () => {
    // The README's Model rule promises the variable for every host; the hook
    // reads its environment literally, so the name has to be spelled out.
    const engine = await getCredentials(
      host({ FAST_JEV_MODEL: 'typesafe/jev-1.13', TYPESAFE_API_KEY: 't' }) as never,
      base,
    );
    expect(engine.model).toBe('typesafe/jev-1.13');

    const settings = await getCredentials(
      {
        env: { get: async () => undefined },
        settings: { read: async () => ({ env: { FAST_JEV_MODEL: 'jev-1.13' } }) },
      } as never,
      base,
    );
    expect(settings.model).toBe('jev-1.13');
  });

  it('lets a configured model win over FAST_JEV_MODEL', async () => {
    const credentials = await getCredentials(
      host({ FAST_JEV_MODEL: 'jev-env' }) as never,
      { ...base, model: 'jev-config' },
    );
    expect(credentials.model).toBeUndefined();
  });

  it('sends the request to that endpoint and names it in the summary', async () => {
    const credentials = await getCredentials(
      host({ TYPESAFE_BASE_URL: 'https://engine.local' }) as never,
      base,
    );
    const urls: string[] = [];
    const respond = jevFetch(() => 0.9);
    const { result } = await compactSession(
      transcript(),
      { ...base, ...credentials, apiKey: 'k' },
      async (url, init) => {
        urls.push(url);
        return respond(url, init);
      },
    );
    expect(urls[0]).toBe('https://engine.local/v1/systemone');
    expect(summarize(result, endpointHost(urls[0]!))).toContain('engine.local');
  });
});

describe('keep signal', () => {
  it('hands a run that kept nothing back to the summarizer', async () => {
    const config = {
      ...resolveHookConfig({ preserveRecentMessages: 1, minReductionRatio: 0 }),
      apiKey: 'k',
    };
    const dropped = (await compactSession(transcript(), config, jevFetch(() => 0.1))).result;
    const survivor = (
      await compactSession(transcript(), config, jevFetch((name) => (name === 'call_t2' ? 0.9 : 0.1)))
    ).result;

    expect(hookFallbackReason(dropped, { ...config, requireKeepSignal: true })).toMatch(
      /^no keep signal \(/,
    );
    expect(hookFallbackReason(survivor, { ...config, requireKeepSignal: true })).toBeNull();
    expect(hookFallbackReason(dropped, config)).toBeNull();
  });

  it('defaults off and can be turned on through userConfig', () => {
    expect(resolveHookConfig({}).requireKeepSignal).toBe(false);
    expect(resolveHookConfig({ requireKeepSignal: true }).requireKeepSignal).toBe(true);
  });
});

describe('session message mapping', () => {
  it('returns the engine objects for untouched messages and handle-less copies for rebuilt ones', () => {
    const messages = transcript();
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    messages[1]!.toolUses[0]!.text = 'x'.repeat(2000);
    messages[2]!.toolResults![0]!.text = 'x'.repeat(2000);
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out).toHaveLength(messages.length);
    expect(out[0]).toBe(messages[0]);
    expect(out[1]?.handle).toBeUndefined();
    expect(out[1]?.toolUses[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.handle).toBeUndefined();
    expect(out[2]?.toolResults?.[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.toolResults?.[0]).toMatchObject({ tool_use_id: 'tool-1', isError: false });
    expect(out[3]).toBe(messages[3]);
    expect(out[4]).toBe(messages[4]);
  });

  it('preserves short dropped-result messages and their handles', () => {
    const messages = transcript();
    messages[1]!.toolUses[0]!.text = 'y'.repeat(100);
    messages[2]!.toolResults![0]!.text = 'y'.repeat(100);
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toBe(messages[2]);
  });
});
describe('OpenCode Zen by explicit configuration', () => {
  it('reaches Zen without a key and sends no authorization header there', async () => {
    // Zen is asked for, not fallen into: with no key the hook resolves TypeSafe
    // and names its missing key, so the free endpoint needs `provider: 'zen'`.
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), provider: 'zen' as const };
    expect(describeProvider(config)).toBe('jev-1.13-free at TypeSafe (no key)');
    const urls: string[] = [];
    const headers: string[][] = [];
    const answers = jevFetch(() => 0.9);
    const { result: output } = await compactSession(transcript(), config, async (url, init) => {
      urls.push(url);
      headers.push(Object.keys(init?.headers ?? {}));
      return answers(url, init);
    });
    expect(urls).toEqual(['https://opencode.ai/zen/v1/systemone']);
    expect(headers).toEqual([['content-type']]);
    expect(output.stats.requests).toBe(1);
  });

  it('keeps a configured baseUrl, a chosen model and a supplied key', async () => {
    const base = resolveHookConfig({ preserveRecentMessages: 1 });
    const asked = (config: HookConfig) => {
      const urls: string[] = [];
      return compactSession(transcript(), config, async (url, init) => {
        urls.push(url);
        return jevFetch(() => 0.9)(url, init);
      }).then(() => urls[0]);
    };
    // A configured endpoint still wins over the provider's own.
    expect(await asked({ ...base, provider: 'zen', baseUrl: 'http://jev.local' })).toBe(
      'http://jev.local',
    );
    // An explicitly chosen model survives the provider's default.
    expect(describeProvider({ ...base, provider: 'zen', model: 'jev-1.13' })).toContain('jev-1.13');
    // A supplied key is carried, and reaches its own endpoint.
    const keyed = { ...base, provider: 'zen' as const, apiKey: 'k' };
    expect(await asked(keyed)).toBe('https://opencode.ai/zen/v1/systemone');
  });
});

describe('hook config from the environment (parity B)', () => {
  it('falls back to FAST_JEV_* when userConfig omits a knob', () => {
    const config = resolveHookConfig(
      {},
      { FAST_JEV_MIN_REDUCTION: '0.1', FAST_JEV_PRESERVE_RECENT: '2', FAST_JEV_KEEP_THRESHOLD: '0.4' },
    );
    expect(config.minReductionRatio).toBe(0.1);
    expect(config.preserveRecentMessages).toBe(2);
    expect(config.keepThreshold).toBe(0.4);
  });

  it('lets a userConfig option win over the environment', () => {
    const config = resolveHookConfig(
      { minReductionRatio: 0.3, compactAtPercent: 50 },
      { FAST_JEV_MIN_REDUCTION: '0.1', FAST_JEV_COMPACT_AT_PERCENT: '90' },
    );
    expect(config.minReductionRatio).toBe(0.3);
    expect(config.compactAtPercent).toBe(50);
  });

  it('reads the boolean knobs from the environment', () => {
    expect(resolveHookConfig({}, { FAST_JEV_REQUIRE_KEEP_SIGNAL: 'true' }).requireKeepSignal).toBe(true);
    expect(
      resolveHookConfig({}, { FAST_JEV_MEASURE_NATIVE_SUMMARY: 'yes' }).measureNativeSummary,
    ).toBe(true);
    expect(resolveHookConfig({}, { FAST_JEV_LOG_DECISIONS: 'yes' }).logDecisions).toBe(true);
    expect(
      resolveHookConfig({ logDecisions: false }, { FAST_JEV_LOG_DECISIONS: 'true' }).logDecisions,
    ).toBe(false);
  });

  it('still defaults when neither option nor environment sets a knob', () => {
    const config = resolveHookConfig({}, { FAST_JEV_MIN_REDUCTION: 'not-a-number' });
    expect(config.minReductionRatio).toBe(0.45);
  });

  it('readEnvConfig pulls every FAST_JEV_* threshold through the literal env getter', async () => {
    const values: Record<string, string> = {
      FAST_JEV_MIN_REDUCTION: '0.1',
      FAST_JEV_PRESERVE_RECENT: '3',
      FAST_JEV_KEEP_THRESHOLD: '0.4',
      FAST_JEV_REQUIRE_KEEP_SIGNAL: 'true',
      FAST_JEV_LOG_DECISIONS: 'true',
    };
    const $ = { env: { get: async (name: string) => values[name] } };
    const env = await readEnvConfig($ as never);
    expect(env['FAST_JEV_MIN_REDUCTION']).toBe('0.1');
    expect(env['FAST_JEV_PRESERVE_RECENT']).toBe('3');
    expect(env['FAST_JEV_KEEP_THRESHOLD']).toBe('0.4');
    expect(env['FAST_JEV_REQUIRE_KEEP_SIGNAL']).toBe('true');
    expect(env['FAST_JEV_LOG_DECISIONS']).toBe('true');
    expect(env['FAST_JEV_COOLDOWN_TOKENS']).toBeUndefined();
  });
});

type HookHandler = (...args: any[]) => Promise<unknown>;

/** Captures the handlers `register` installs, so tests can drive them directly. */
function hookHandlers(options: Record<string, unknown> = {}): Map<string, HookHandler> {
  const handlers = new Map<string, HookHandler>();
  const on = (name: string, handler: HookHandler) => {
    handlers.set(name, handler);
  };
  register(on as never, options as never);
  return handlers;
}

type HookFetch = (
  url: string,
  init?: { body?: string },
) => Promise<{ status: number; ok: boolean; text: string }>;

function hookHost(overrides: {
  env?: Record<string, string>;
  percent?: number;
  compactError?: Error;
  commandError?: Error;
  fetch?: HookFetch;
} = {}) {
  const logs: string[] = [];
  const compact = vi.fn(async () => {
    if (overrides.compactError) throw overrides.compactError;
  });
  const commandRun = vi.fn(async (_args: unknown) => {
    if (overrides.commandError) throw overrides.commandError;
    return { text: '' };
  });
  const next = vi.fn(async (event: unknown) => event);
  const $ = {
    env: { get: async (name: string) => overrides.env?.[name] },
    settings: { read: async () => ({ env: {} }) },
    session: {
      usage: async () => ({ context: { percent: overrides.percent ?? 90, tokens: 90000 } }),
      compact,
    },
    ui: {
      log: (text: string) => {
        logs.push(text);
      },
      toast: () => {},
    },
    command: { run: commandRun },
    http: {
      fetch:
        overrides.fetch ?? (async () => ({ status: 200, ok: true, text: '{"answers":{}}' })),
    },
    fs: { read: async () => '', write: async () => {} },
  };
  return { $, logs, compact, commandRun, next };
}

async function compactLogs(
  options: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<string[]> {
  const handler = hookHandlers(options).get('session.compact')!;
  const { $, logs, next } = hookHost({ env, fetch: jevFetch(() => 0.9) });
  await handler($, { messages: transcript(), trigger: 'manual', instructions: '' }, next);
  return logs;
}

describe('per-call decision log', () => {
  const base = { apiKey: 'k', preserveRecentMessages: 1 };
  const decisions = (logs: string[]) => logs.filter((line) => line.startsWith('decisions'));

  it('stays silent by default', async () => {
    expect(decisions(await compactLogs(base))).toEqual([]);
  });

  it('emits decision lines when the plugin option is on', async () => {
    const lines = decisions(await compactLogs({ ...base, logDecisions: true }));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toMatch(/^decisions(:| \()/);
  });

  it('turns on from FAST_JEV_LOG_DECISIONS', async () => {
    expect(decisions(await compactLogs(base, { FAST_JEV_LOG_DECISIONS: 'true' })).length).toBeGreaterThan(0);
  });

  it('lets an explicit option beat the environment', async () => {
    expect(
      decisions(await compactLogs({ ...base, logDecisions: false }, { FAST_JEV_LOG_DECISIONS: 'true' })),
    ).toEqual([]);
  });
});

describe('headless auto-compact guards', () => {
  const headless = 'auto-compact unavailable in headless session';
  const event = { agentId: 'a1' };
  const queued = (logs: string[]) =>
    logs.filter((line) => line.startsWith('auto-compact queued as /compact for this headless session ('));

  it('queues /compact once and skips later turns', async () => {
    const handler = hookHandlers().get('turn.complete')!;
    const { $, logs, compact, commandRun, next } = hookHost({ compactError: new Error(headless) });
    await handler($, event, next);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(commandRun).toHaveBeenCalledTimes(1);
    expect(commandRun).toHaveBeenCalledWith({ command: 'compact' });
    expect(queued(logs)).toEqual([
      `auto-compact queued as /compact for this headless session (${headless})`,
    ]);
    expect(logs.some((line) => line.startsWith('auto-compact skipped ('))).toBe(false);

    await handler($, event, next);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(commandRun).toHaveBeenCalledTimes(1);
    expect(queued(logs)).toHaveLength(1);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('catches and logs a failing queued command', async () => {
    const handler = hookHandlers().get('turn.complete')!;
    const { $, logs, commandRun } = hookHost({
      compactError: new Error(headless),
      commandError: new Error('no such command'),
    });
    await handler($, event, async () => undefined);
    expect(commandRun).toHaveBeenCalledTimes(1);
    expect(queued(logs)).toHaveLength(1);
    expect(logs).toContain('auto-compact /compact failed (no such command)');
  });

  it('logs and retries other compact errors', async () => {
    const handler = hookHandlers().get('turn.complete')!;
    const { $, logs, compact, commandRun, next } = hookHost({
      compactError: new Error('network down'),
    });
    await handler($, event, next);
    await handler($, event, next);
    expect(compact).toHaveBeenCalledTimes(2);
    expect(commandRun).not.toHaveBeenCalled();
    expect(logs).toEqual(['auto-compact skipped (network down)', 'auto-compact skipped (network down)']);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('keeps the success path unchanged', async () => {
    const handler = hookHandlers().get('turn.complete')!;
    const { $, logs, compact, commandRun, next } = hookHost();
    await handler($, event, next);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(commandRun).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not compact below the configured threshold', async () => {
    const handler = hookHandlers().get('turn.complete')!;
    const { $, compact, commandRun, next } = hookHost({ percent: 10 });
    await handler($, event, next);
    expect(compact).not.toHaveBeenCalled();
    expect(commandRun).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
