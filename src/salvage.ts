import { redactText } from './redact.js';

const HEADER = '[fast-jev-compaction salvaged identifiers from the dropped result (redacted):';
const FOOTER = '\n]';

/**
 * Assigned values never survive in a salvaged line: `TOKEN=abc` becomes
 * `TOKEN`, so a secret cannot ride along with an identifier we chose to keep.
 */
const ASSIGNED = /(\b[A-Z][A-Z0-9_]*\b|\b[A-Za-z][A-Za-z0-9_-]*(?:token|secret|password|key|auth|cookie))\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;

function clean(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function keepSafe(line: string): string {
  return redactText(line.replace(ASSIGNED, '$1'));
}

/** Collects identifiers from the entire dropped result, de-duplicated. */
function collect(text: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const add = (kind: string, value: string, max = 160): void => {
    const safe = keepSafe(clean(value)).slice(0, max);
    if (!safe) return;
    const key = `${kind}:${safe}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(`${kind}: ${safe}`);
  };

  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi)) add('url', match[0]);

  // A drive path needs a word boundary before its letter, so `https://` cannot
  // read `s:` as a drive; a Unix path must not start inside a URL or a word.
  for (const match of text.matchAll(/\b[A-Za-z]:[\\/][A-Za-z0-9._~+@%:\\/-]+/g)) {
    add('path', match[0]);
  }
  for (const match of text.matchAll(/(?<![\w:\\\\/])\/[A-Za-z0-9._~+@%:\\/-]+/g)) {
    add('path', match[0]);
  }

  const uuids: string[] = [];
  for (const match of text.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi)) {
    uuids.push(match[0]);
    add('uuid', match[0]);
  }
  for (const match of text.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
    // A hex run inside a UUID is already represented by the UUID itself.
    if (uuids.some((uuid) => uuid.toLowerCase().includes(match[0].toLowerCase()))) continue;
    add('sha', match[0]);
  }

  for (const match of text.matchAll(
    /(?:process\.env\.|\$\{)([A-Z][A-Z0-9_]{2,})\}?/g,
  )) {
    if (match[1]) add('env', match[1]);
  }
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/g)) add('env', match[0]);

  for (const match of text.matchAll(
    /\b(exit(?:\s+code)?|status|code)\s*[:=]?\s*(-?\d+)\b/gi,
  )) {
    if (match[1] && match[2]) add('exit', `${match[1].toLowerCase()} ${match[2]}`);
  }

  for (const line of text.split(/\r?\n/)) {
    if (/(?:FAIL(?:ED|URE)?|Error:|Exception|panic:|fatal:)/i.test(line)) {
      add('failure', line, 200);
    }
  }
  return items;
}

/**
 * A clearly marked, capped block of identifiers worth keeping from a dropped
 * result. Returns '' when there is nothing to salvage or anything throws; the
 * caller then emits only the plain head and note.
 */
export function salvageIdentifiers(text: string, maxChars = 600): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  try {
    const items = collect(text);
    if (items.length === 0 || HEADER.length + FOOTER.length > maxChars) return '';
    const out = [HEADER];
    let used = HEADER.length;
    let index = 0;
    for (; index < items.length; index += 1) {
      const line = `\n- ${items[index]!}`;
      if (used + line.length + FOOTER.length > maxChars) break;
      out.push(line);
      used += line.length;
    }
    if (index < items.length) {
      const marker = `\n[… ${items.length - index} more]`;
      if (used + marker.length + FOOTER.length <= maxChars) {
        out.push(marker);
        used += marker.length;
      }
    }
    out.push(']');
    return out.join('');
  } catch {
    return '';
  }
}
