/**
 * High-confidence credential redaction for data sent to Jev. Field names and
 * surrounding text survive; only values that look like credentials go away.
 * Every pass is a single linear scan, so a large input stays linear overall.
 */

const REDACTED = '[REDACTED]';

/**
 * A credential-shaped name: a tail such as `token` or `api_key`, optionally
 * preceded by one prefix (`access_`, `client-`, `x-`, ...) and one separator.
 * Anchoring the tail keeps `tokenCount` and `keyboard` out.
 */
const CREDENTIAL_TAIL =
  '(?:tokens?|secrets?|passwords?|passwd|pwd|api[_-]?keys?|apikey|authorization|auth|cookies?|credentials?|passphrase|sessions?|session[_-]?keys?|private[_-]?keys?|signing[_-]?keys?)';
const CREDENTIAL_NAME = `(?:(?:access|refresh|id|auth|api|client|private|session|x|bearer|github|openai|aws)[_-]?)?(?:[A-Za-z][A-Za-z0-9]*[_-])?${CREDENTIAL_TAIL}`;

const PREFIX_TOKENS = /(?:sk-or-|sk-|ghp_|github_pat_|xox[a-z]*[-_]?|AKIA)[A-Za-z0-9_-]{6,}/g;
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi;
const QUOTED_DOUBLE = new RegExp(`("?${CREDENTIAL_NAME}"?\\s*[:=]\\s*)"[^"\\r\\n]*"`, 'gi');
const QUOTED_SINGLE = new RegExp(`('?${CREDENTIAL_NAME}'?\\s*[:=]\\s*)'[^'\\r\\n]*'`, 'gi');
const UNQUOTED = new RegExp(
  `(?<![\\w-])(${CREDENTIAL_NAME})(?![\\w-])(\\s*[:=]\\s*)(?!(?:Bearer|Basic)\\b)([^\\s,;"'\`}\\]]+)`,
  'gi',
);
const FLAG = new RegExp(
  `(--${CREDENTIAL_NAME})(?![\\w-])([=\\s]+)(?!(?:Bearer|Basic)\\b)([^\\s,;"'\`}\\]]+)`,
  'gi',
);

/** Replaces a PEM private-key block, using indexOf so no regex backtracks. */
function redactPem(text: string): string {
  const beginMarker = '-----BEGIN ';
  const keyMarker = 'PRIVATE KEY-----';
  let from = 0;
  let out = '';
  while (from < text.length) {
    const begin = text.indexOf(beginMarker, from);
    if (begin < 0) break;
    // A PEM header is short; never scan an unbounded tail for its label.
    const header = text.slice(begin, begin + 160);
    const labelEnd = header.indexOf(keyMarker);
    const lineEnd = header.indexOf('\n');
    if (labelEnd < 0 || labelEnd > 120 || (lineEnd >= 0 && labelEnd > lineEnd)) {
      out += text.slice(from, begin + beginMarker.length);
      from = begin + beginMarker.length;
      continue;
    }
    const label = header.slice(beginMarker.length, labelEnd + keyMarker.length);
    const end = text.indexOf(`-----END ${label}`, begin + label.length + beginMarker.length);
    if (end < 0) {
      out += text.slice(from, begin + beginMarker.length);
      from = begin + beginMarker.length;
      continue;
    }
    const close = text.indexOf('-----', end + 8);
    const after = close < 0 ? text.length : close + 5;
    out += `${text.slice(from, begin)}${REDACTED}`;
    from = after;
  }
  return from === 0 ? text : out + text.slice(from);
}

/** Escapes literal text for use as an alternative in one RegExp. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Removes known exact values in one pass, longest first so prefixes cannot survive. */
function removeExact(text: string, exactValues: readonly string[] | undefined): string {
  if (!exactValues || exactValues.length === 0) return text;
  const literals = [...new Set(exactValues.filter((value) => typeof value === 'string' && value.length >= 4))]
    .sort((a, b) => b.length - a.length);
  if (literals.length === 0) return text;
  // A very short value would redact ordinary words, so only real keys are removed.
  return text.replace(new RegExp(literals.map(escapeRegex).join('|'), 'g'), REDACTED);
}

/** Redacts one string without changing its non-credential characters. */
export function redactText(text: string, exactValues?: readonly string[]): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  let redacted = redactPem(text);
  redacted = redacted.replace(PREFIX_TOKENS, REDACTED);
  redacted = redacted.replace(JWT, REDACTED);
  redacted = redacted.replace(URL_USERINFO, `$1${REDACTED}@`);
  redacted = redacted.replace(AUTH_SCHEME, `$1 ${REDACTED}`);
  redacted = redacted.replace(QUOTED_DOUBLE, `$1"${REDACTED}"`);
  redacted = redacted.replace(QUOTED_SINGLE, `$1'${REDACTED}'`);
  redacted = redacted.replace(UNQUOTED, `$1$2${REDACTED}`);
  redacted = redacted.replace(FLAG, `$1$2${REDACTED}`);
  return removeExact(redacted, exactValues);
}

/**
 * Deep-copies strings, arrays and plain objects, replacing credential values.
 * Other objects (dates, maps, class instances) and cycles are left as they are:
 * Jev state and questions are JSON-shaped, so they never need rewriting.
 */
export function redactDeep<T>(value: T, exactValues?: readonly string[]): T {
  const seen = new WeakSet<object>();
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') return redactText(input, exactValues);
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input)) return input;
    seen.add(input);
    if (Array.isArray(input)) return input.map(walk);
    if (Object.getPrototypeOf(input) !== Object.prototype) return input;
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(input)) copy[key] = walk(entry);
    return copy;
  };
  return walk(value) as T;
}
