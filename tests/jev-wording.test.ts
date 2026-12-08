import { describe, expect, it } from 'vitest';
import { questionsFor, STATE_CONTEXT, STATE_CONTEXT_TEXT } from '../src/index.js';

const call = { id: 't1', tool: 'Read', input: { file_path: 'a.ts' }, resultChars: 42 };

describe('Jev question wording', () => {
  it('asks about the open task instead of saying anything can be re-run', () => {
    expect(STATE_CONTEXT).not.toMatch(/re-run|re-read/);
    expect(STATE_CONTEXT_TEXT).not.toMatch(/re-run|reload/);
    const questions = questionsFor(call as Parameters<typeof questionsFor>[0]);
    expect(questions.call_t1?.instructions).toBe(
      "The assistant's next steps depend on tool call t1 (Read): what it did or what it found is still relevant to the open task",
    );
    expect(questions.result_t1?.instructions).toBe(
      "The assistant will need exact details from the output of tool call t1 (Read, 42 chars), such as values, paths, errors or ids, that later messages do not restate",
    );
  });
});
