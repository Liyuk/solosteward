/** Secret redaction and failure signatures shared by lane prompts, notes, and logs. */
import { createHash } from 'node:crypto';
import { posix as pathPosix } from 'node:path';

const SECRET = [
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /\bgh[pousr]_[A-Za-z0-9_]+/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer[ \t]+\S+/gi,
  /\b(?:token|secret|password|api[_-]?key)[ \t]*[:=][ \t]*["']?\S+/gi,
];

export function redactSecrets(text: string): string {
  if (typeof text !== 'string') return '';
  let out = text;
  for (const pattern of SECRET) out = out.replace(pattern, '[redacted]');
  return out;
}

const DEFAULT_CLIP_MAX = 2000;
const DEFAULT_ONE_LINE_MAX = 240;

/** Positive clip bound, +Infinity for the full cleaned string, or null to return ''. */
function resolveClipMax(max: unknown, fallback: number): number | null {
  if (typeof max !== 'number' || Number.isNaN(max)) return fallback;
  if (max === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (max <= 0) return null;
  const limit = Math.floor(max);
  if (limit <= 0) return null;
  return limit;
}

function clipClean(text: string, limit: number): string {
  const clean = redactSecrets(text).replace(/\r/g, '').trim();
  if (limit === Number.POSITIVE_INFINITY || clean.length <= limit) return clean;
  const sliced = clean.slice(-limit);
  const firstCode = sliced.charCodeAt(0);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    return sliced.slice(1);
  }
  return sliced;
}

export function clipRedacted(text: string, max = DEFAULT_CLIP_MAX): string {
  if (typeof text !== 'string') return '';
  const limit = resolveClipMax(max, DEFAULT_CLIP_MAX);
  if (limit === null) return '';
  return clipClean(text, limit);
}

export function oneLine(text: string, max = DEFAULT_ONE_LINE_MAX): string {
  if (typeof text !== 'string') return '';
  const limit = resolveClipMax(max, DEFAULT_ONE_LINE_MAX);
  if (limit === null) return '';
  return clipClean(text, limit).replace(/\s+/g, ' ').trim();
}

export function diffHasSecret(diff: string): boolean {
  if (typeof diff !== 'string') return false;
  const added = diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !/^\+\+\+(?:$|\s)/.test(line))
    .map((line) => line.slice(1))
    .join('\n');
  return redactSecrets(added) !== added;
}

function normalizeSensitivePath(p: string): string {
  const withSlashes = p.trim().replace(/\\/g, '/');
  if (!withSlashes) return '';
  return pathPosix.normalize(`/${withSlashes}`).replace(/^\/+/, '').replace(/\/+$/, '');
}

function unquoteGitPath(input: string, startIndex: number): { value: string; nextIndex: number } | null {
  if (input[startIndex] !== '"') return null;
  const bytes: number[] = [];
  for (let i = startIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      return { value: Buffer.from(bytes).toString('utf8'), nextIndex: i + 1 };
    }
    if (ch === '\\') {
      i++;
      if (i >= input.length) return null;
      const esc = input[i];
      switch (esc) {
        case 'a': bytes.push(0x07); break;
        case 'b': bytes.push(0x08); break;
        case 't': bytes.push(0x09); break;
        case 'n': bytes.push(0x0a); break;
        case 'v': bytes.push(0x0b); break;
        case 'f': bytes.push(0x0c); break;
        case 'r': bytes.push(0x0d); break;
        case '"': bytes.push(0x22); break;
        case '\\': bytes.push(0x5c); break;
        default:
          if (esc >= '0' && esc <= '7' && /^[0-7]{3}/.test(input.slice(i, i + 3))) {
            bytes.push(parseInt(input.slice(i, i + 3), 8));
            i += 2;
          } else {
            for (const b of Buffer.from(esc, 'utf8')) bytes.push(b);
          }
          break;
      }
    } else {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }
  return null;
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function extractDiffPaths(block: string): string[] {
  const lines = block.split('\n');
  const header = (lines[0] ?? '').replace(/\r$/, '');
  const paths: string[] = [];

  if (header.startsWith('diff --git ')) {
    const rest = header.slice('diff --git '.length);
    if (rest.startsWith('"')) {
      const aRes = unquoteGitPath(rest, 0);
      if (aRes && rest[aRes.nextIndex] === ' ') {
        const restB = rest.slice(aRes.nextIndex + 1);
        const bRes = restB.startsWith('"') ? unquoteGitPath(restB, 0) : null;
        const rawB = bRes && bRes.nextIndex === restB.length ? bRes.value : restB;
        paths.push(stripDiffPrefix(aRes.value, 'a/'), stripDiffPrefix(rawB, 'b/'));
      }
    } else if (rest.startsWith('a/')) {
      const quoteBIdx = rest.indexOf(' "b/');
      if (quoteBIdx !== -1) {
        const bRes = unquoteGitPath(rest, quoteBIdx + 1);
        if (bRes && bRes.nextIndex === rest.length) {
          paths.push(stripDiffPrefix(rest.slice(0, quoteBIdx), 'a/'), stripDiffPrefix(bRes.value, 'b/'));
        }
      }
      if (paths.length === 0) {
        const splitIndices: number[] = [];
        let searchFrom = 2;
        while (true) {
          const idx = rest.indexOf(' b/', searchFrom);
          if (idx === -1) break;
          splitIndices.push(idx);
          searchFrom = idx + 1;
        }
        if (splitIndices.length === 1) {
          const idx = splitIndices[0];
          paths.push(rest.slice(2, idx), rest.slice(idx + 3));
        } else if (splitIndices.length > 1) {
          const equalSplit = splitIndices.find((idx) => rest.slice(2, idx) === rest.slice(idx + 3));
          if (equalSplit !== undefined) {
            paths.push(rest.slice(2, equalSplit), rest.slice(equalSplit + 3));
          } else {
            for (const idx of splitIndices) {
              paths.push(rest.slice(2, idx), rest.slice(idx + 3));
            }
          }
        }
      }
    }
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (line.startsWith('@@') || line.startsWith('--- ') || line.startsWith('+++ ')) break;
    const meta = line.match(/^(?:rename|copy) (?:from|to) (.+)$/);
    if (meta) {
      const raw = meta[1];
      if (raw.startsWith('"')) {
        const unquoted = unquoteGitPath(raw, 0);
        if (unquoted && unquoted.nextIndex === raw.length) {
          paths.push(unquoted.value);
          continue;
        }
      }
      paths.push(raw);
    }
  }

  return paths.map(normalizeSensitivePath).filter(Boolean);
}

/** Drop hunks whose path matches a configured sensitive path. Always redact secrets. */
export function redactDiff(diff: string, sensitivePaths: readonly string[]): string {
  if (typeof diff !== 'string') return '';
  const paths = Array.isArray(sensitivePaths) ? sensitivePaths : [];
  const needles = paths.filter((p): p is string => typeof p === 'string').map(normalizeSensitivePath).filter(Boolean);
  const blocks = diff.split(/(?=^diff --git )/m);
  const kept = blocks.map((block) => {
    const header = (block.split('\n')[0] ?? '').replace(/\r$/, '');
    if (header.startsWith('diff --git ') && needles.length > 0) {
      const paths = extractDiffPaths(block);
      if (paths.some((p) => needles.some((needle) => p === needle || p.startsWith(needle + '/')))) {
        return `${redactSecrets(header)}\n[redacted sensitive path]\n`;
      }
    }
    return redactSecrets(block);
  });
  return kept.join('');
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const FAILURE_LINE_RE = /\b(?:not ok|error|fail|assert|expected|cannot find)\b|error|fail|assert/i;
const WRAPPER_LINE_RE = /^(?:check command failed|local tests failed)$/i;

function normalizeFailureLine(line: string): string {
  return redactSecrets(line)
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    // Timestamps
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, ' ')
    // Durations
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|ns|sec|min|[smh])\b/gi, ' ')
    // Run IDs and UUIDs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\brun[_-]?id\s*[:=]\s*\S+/gi, 'run_id')
    .replace(/\brun-[a-z0-9-]*\d[a-z0-9-]*/gi, '<run>')
    .replace(/\/runs\/\d+/gi, '/runs/<id>')
    // Worktree and temp paths
    .replace(/(?:[^\s:'"()]+[/\\])*worktrees[/\\][^/\s:'"()]+[/\\]/gi, '')
    .replace(/(?:\/private)?\/var\/folders\/[^\s:'"()]+\/T\/[^/\s:'"()]+/g, '<tmp>')
    .replace(/(?:\/private)?\/tmp\/[^/\s:'"()]+/g, '<tmp>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s:'"()]+\\AppData\\Local\\Temp\\[^\\\s:'"()]+/gi, '<tmp>')
    .replace(/\/(?:Users|home)\/[^/\s:'"()]+/g, '<home>')
    // Hex / SHA strings
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{8,64}\b/gi, '<hex>')
    // Numbers
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Compute a deterministic signature for a check or CI failure output.
 * Returns `<8-char-hash>: <first normalized line>`.
 */
export function failureSignature(text: string): string {
  const raw = typeof text === 'string' ? text : '';
  const rawLines = raw
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(/\r/g, '')
    .split('\n');

  const failureLines: string[] = [];
  const fallbackLines: string[] = [];

  for (const raw of rawLines) {
    const norm = normalizeFailureLine(raw);
    if (!norm) continue;
    if (fallbackLines.length < 5) fallbackLines.push(norm);
    if (!WRAPPER_LINE_RE.test(norm) && FAILURE_LINE_RE.test(raw) && failureLines.length < 5) {
      failureLines.push(norm);
    }
    if (failureLines.length >= 5) break;
  }

  const kept = failureLines.length > 0 ? failureLines : (fallbackLines.length > 0 ? fallbackLines : ['unknown failure']);
  const hash = createHash('sha256').update(kept.join('\n')).digest('hex').slice(0, 8);
  const firstLine = kept[0].slice(0, 120);
  return `${hash}: ${firstLine}`;
}

/** Extract the normalized first line from a `failureSignature` string. */
export function failureSignatureLine(signature: string): string {
  if (typeof signature !== 'string') return '';
  return signature.replace(/^[0-9a-f]{8}:\s*/, '');
}
