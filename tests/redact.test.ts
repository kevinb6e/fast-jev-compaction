import { describe, expect, it } from 'vitest';
import { buildJevRequest, redactDeep, redactText } from '../src/index.js';

// Credential-shaped strings are assembled at run time so no live-looking
// literal sits in the repository.
const token = (prefix: string, body = 'abcdef0123456789') => `${prefix}${body}`;
const OPENAI = token('sk-', 'proj0123456789abcdef');
const GITHUB = token('ghp_', '0123456789abcdefghij');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJl'].join('.');
const PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA0123456789abcdef',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

describe('redactText', () => {
  it('removes well-known token prefixes', () => {
    expect(redactText(`key ${OPENAI} end`)).toBe('key [REDACTED] end');
    expect(redactText(`key ${GITHUB} end`)).toBe('key [REDACTED] end');
  });

  it('removes JWTs and PEM private keys whole', () => {
    expect(redactText(`jwt ${JWT} end`)).toBe('jwt [REDACTED] end');
    expect(redactText(`before\n${PEM}\nafter`)).toBe('before\n[REDACTED]\nafter');
  });

  it('keeps the URL shape but removes userinfo', () => {
    expect(redactText('https://alice:hunter2@example.com/path')).toBe(
      'https://[REDACTED]@example.com/path',
    );
  });

  it('removes authorization schemes', () => {
    expect(redactText('Authorization: Bearer abc.def-123')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
  });

  it('redacts credential-shaped assignments and flags, keeping the name', () => {
    expect(redactText('API_KEY=somevalue next')).toBe('API_KEY=[REDACTED] next');
    expect(redactText('{"client_secret": "shhh"}')).toBe('{"client_secret": "[REDACTED]"}');
    expect(redactText('--token abc123')).toBe('--token [REDACTED]');
  });

  it('leaves ordinary text alone', () => {
    const text = 'tokenCount is 3; the keyboard shortcut is Ctrl+K; file src/a.ts';
    expect(redactText(text)).toBe(text);
  });

  it('removes exact values the caller already holds', () => {
    const held = 'held-value-0123456789';
    expect(redactText(`auth ${held} end`, [held])).toBe('auth [REDACTED] end');
  });

  it('stays linear on a large input', () => {
    const chunk = `${'word '.repeat(20)}${OPENAI} https://user:pass@host/x?token=abc\n`;
    const large = chunk.repeat(Math.ceil(100_000 / chunk.length));
    const started = Date.now();
    const out = redactText(large, [OPENAI]);
    const elapsed = Date.now() - started;
    expect(out).not.toContain(OPENAI);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('redactDeep', () => {
  it('copies containers, redacts strings and leaves the input untouched', () => {
    const input = {
      history: [{ text: `use ${OPENAI}` }],
      name: 'kept',
      count: 2,
    };
    const out = redactDeep(input);
    expect(out).toEqual({
      history: [{ text: 'use [REDACTED]' }],
      name: 'kept',
      count: 2,
    });
    expect(out).not.toBe(input);
    expect(out.history).not.toBe(input.history);
    expect(input.history[0]!.text).toContain(OPENAI);
  });
});

describe('the Jev request body', () => {
  it('carries no credential the redactor knows, while the header keeps the key', () => {
    const apiKey = token('sk-or-v1-', '0123456789abcdef');
    const request = buildJevRequest({ apiKey }, `tool: ${OPENAI}`, {
      call_t1: { type: 'noul', instructions: `see ${GITHUB}` },
    });
    expect(request.headers.authorization).toBe(`Bearer ${apiKey}`);
    expect(request.body).not.toContain(OPENAI);
    expect(request.body).not.toContain(GITHUB);
    expect(request.body).not.toContain(apiKey);
    expect(request.body).toContain('[REDACTED]');
  });
});
