import { describe, expect, it } from 'vitest';
import { salvageIdentifiers, truncatedResultText } from '../src/index.js';

const output = [
  'compiling module',
  'compiling module',
  'FAIL  tests/hook.test.ts > session message mapping',
  'Error: cannot resolve ../src/salvage.js from tests/hook.test.ts',
  'see https://vitest.dev/guide/common-errors for help',
  'exit code 1',
  'TOKEN=supersecretvalue',
  'id 6e1da50f-1a2b-3c4d-5e6f-7a8b9c0d1e2f',
].join('\n');

describe('salvageIdentifiers', () => {
  it('keeps paths, failures, urls, exit codes and ids from the whole result', () => {
    const salvaged = salvageIdentifiers(output, 600);
    expect(salvaged).toContain('tests/hook.test.ts');
    expect(salvaged).toContain('https://vitest.dev/guide/common-errors');
    expect(salvaged).toContain('exit code 1');
    expect(salvaged).toContain('6e1da50f-1a2b-3c4d-5e6f-7a8b9c0d1e2f');
    expect(salvaged).toContain('FAIL');
    expect(salvaged.startsWith('[fast-jev-compaction salvaged')).toBe(true);
    expect(salvaged.endsWith(']')).toBe(true);
  });

  it('never carries an assigned value', () => {
    expect(salvageIdentifiers(output, 600)).not.toContain('supersecretvalue');
  });

  it('honours the cap and disables at zero', () => {
    const small = salvageIdentifiers(output, 200);
    expect(small.length).toBeLessThanOrEqual(200);
    expect(salvageIdentifiers(output, 0)).toBe('');
  });

  it('returns nothing for plain text', () => {
    expect(salvageIdentifiers('just some words', 600)).toBe('');
  });

  it('survives pathological input', () => {
    expect(() => salvageIdentifiers('/'.repeat(50_000), 600)).not.toThrow();
    expect(salvageIdentifiers('/'.repeat(50_000), 600).length).toBeLessThanOrEqual(600);
  });
});

describe('truncatedResultText', () => {
  it('adds the salvaged block after the head and note when asked', () => {
    const text = `${'preamble '.repeat(200)}\n${output}`;
    const out = truncatedResultText(text, false, 150, 600);
    expect(out.startsWith(text.slice(0, 150))).toBe(true);
    expect(out).toContain('fast-jev-compaction truncated');
    expect(out).toContain('salvaged identifiers');
    expect(out).toContain('tests/hook.test.ts');
    expect(out).not.toContain('supersecretvalue');
  });

  it('keeps the old output when the salvage cap is omitted', () => {
    const text = `head\n${output}`;
    const out = truncatedResultText(text, false, 10);
    expect(out).not.toContain('salvaged identifiers');
  });
});
