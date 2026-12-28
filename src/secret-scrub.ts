





import type { FileHandle } from 'node:fs/promises';

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_AUTH_RE = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/)([^:@\s/]*):([^@\s/]+)@/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SLACK_RE = /\b(?:xox[bpars]-[0-9A-Za-z-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})\b/g;
const GITHUB_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const SENTRY_RE = /\bsntry[su]_[A-Za-z0-9+/=_-]{20,}/g;
const AWS_RE = /\b(?:AKIA|ASIA|AROA|AIDA)[0-9A-Z]{16}\b/g;
const GOOGLE_API_RE = /\bAIza[0-9A-Za-z_-]{35,}\b/g;
const SK_KEY_RE = /\b(?:sk-(?:proj-|svcacct-|admin-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,})\b/g;
const PAYMENT_RE = /\$?\baact_[\w:$=+/-]{20,}|\bwhsec_[A-Za-z0-9+/=]{20,}|\bre_(?=\w*\d)(?=\w*[A-Z])[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}/g;
const BEARER_RE = /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]{16,})/gi;
const BASIC_RE = /(\bBasic[ \t]+)([A-Za-z0-9+/=]{16,})/g;
const ENV_LINE_RE = /^([ \t]*(?:(?:\d+[:|]|[-*])[ \t]*)?(?:export[ \t]+)?)([A-Z][A-Z0-9_]{2,})([ \t]*=[ \t]*)(.+)$/gm;
const KV_SECRET_RE = /([?&"']?(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|client[-_]?secret|auth[-_]?token|secret[-_]?key|x-api-key)["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9._~+/=-]{12,})(["']?)/gi;

const SENSITIVE_ENV_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH_KEY|PRIVATE_KEY|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|CREDENTIAL)/;
const NON_SECRET_ENV_SUFFIX_RE = /(?:_PATH|_FILE|_DIR|_COUNT|_LIMIT|_TIMEOUT|_MS|_SECONDS|_ENABLED|_DISABLED|_MODE|_NAME|_TYPE|_HEADER|_PREFIX|_LENGTH|_MIN|_MAX|_TOKENS|_URL|_URI|_HOST|_PORT|_USER)$/;
const IGNORED_ENV_KEYS = new Set(['PWD', 'OLDPWD', 'PUBLIC_KEY']);
const PLACEHOLDER_VALUE_RE = /^(?:true|false|null|undefined|none|changeme|example|redacted|\[segredo:[^\]]+\])$/i;
const PURE_HEX_RE = /^[0-9a-fA-F]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const URL_SPAN_RE = /https?:\/\/[^\s"'<>]+/gi;
const PATH_SPAN_RE = /(?:[A-Za-z]:\\[^\s"'<>]+|(?:^|[\s"'(=:])\/(?:[\w.@+-]+\/)+[\w.@+-]*)/gm;
const ENTROPY_TOKEN_RE = /[A-Za-z0-9_+/-]{24,}=*/g;
const FILE_EXT_RE = /^\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|txt|log|css|html|map|png|jpg|jpeg|gif|webp|svg|rs|py|go|yml|yaml|toml|lock)\b/i;

export function shannonEntropy(value: string): number {
  if (!value.length) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelySkKey(token: string): boolean {
  if (/^(?:sk-(?:proj|svcacct|admin|ant-api\d+)-|(?:sk|rk)_(?:live|test)_)/.test(token)) return true;
  const body = token.slice(3);
  return /\d/.test(body) || (/[a-z]/.test(body) && /[A-Z]/.test(body));
}

function isPlaceholderOrPath(raw: string): boolean {
  const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!trimmed || trimmed.length < 4 || /^\d+$/.test(trimmed)) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (trimmed.startsWith('$') || trimmed.startsWith('<') && trimmed.endsWith('>')) return true;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('~/') || /^[A-Za-z]:\\/.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed) && !/^https?:\/\/[^:@\s/]+:[^@\s/]+@/i.test(trimmed)) return true;
  return false;
}

function collectSpans(text: string, regex: RegExp, spans: Array<[number, number]>) {
  regex.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = regex.exec(text)) !== null;) {
    spans.push([match.index, match.index + match[0].length]);
  }
}

/** Sorts spans by start ascending, end descending, and prunes dominated spans without merging overlaps. */
export function normalizeSpans(spans: readonly [number, number][]): Array<[number, number]> {
  if (spans.length <= 1) return spans.slice();
  const sorted = spans.slice().sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const kept: Array<[number, number]> = [];
  let maxEnd = -1;
  for (const span of sorted) {
    if (span[1] > maxEnd) {
      kept.push(span);
      maxEnd = span[1];
    }
  }
  return kept;
}

function isEntropyCandidate(token: string): boolean {
  return token.length >= 32 && token.length <= 512 && !/[/_-]/.test(token);
}

function secretCharClasses(token: string): number {
  if (!isEntropyCandidate(token)) return 0;
  if (PURE_HEX_RE.test(token) || UUID_RE.test(token) || /^(?:[A-Z][a-z]{2,}|\d+)+$/.test(token)) return 0;
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /\d/.test(token);
  if (!hasDigit || !(hasLower || hasUpper)) return 0;
  return (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0);
}

function scrubEntropy(text: string): string {
  let excluded: Array<[number, number]> | null = null;
  let spanCursor = 0;
  let out = '';
  let lastIndex = 0;

  ENTROPY_TOKEN_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = ENTROPY_TOKEN_RE.exec(text)) !== null;) {
    const token = match[0];
    if (!isEntropyCandidate(token)) continue;
    const offset = match.index;
    const end = offset + token.length;
    const prev = offset > 0 ? text[offset - 1] : '';
    const next = end < text.length ? text[end] : '';
    if (prev === '/' || prev === '\\' || prev === '.' || prev === '@') continue;
    if (next === '/' || next === '\\') continue;
    if (next === '.' && FILE_EXT_RE.test(text.slice(end, end + 12))) continue;
    const classes = secretCharClasses(token);
    if (!classes) continue;
    if (excluded === null) {
      const rawExcluded: Array<[number, number]> = [];
      if (text.includes('://')) collectSpans(text, URL_SPAN_RE, rawExcluded);
      if (text.includes('/') || text.includes('\\')) collectSpans(text, PATH_SPAN_RE, rawExcluded);
      excluded = normalizeSpans(rawExcluded);
    }
    if (excluded.length) {
      while (spanCursor < excluded.length && excluded[spanCursor]![1] < end) spanCursor++;
      if (spanCursor < excluded.length && excluded[spanCursor]![0] <= offset) continue;
    }
    const threshold = classes >= 3 ? 3.8 : 4.1;
    if (shannonEntropy(token) < threshold) continue;
    out += text.slice(lastIndex, offset) + '[segredo:entropy]';
    lastIndex = end;
  }

  return lastIndex === 0 ? text : out + text.slice(lastIndex);
}

/** Options for `scrubSecrets`. */
export interface ScrubSecretsOptions {
  /** Skip the high-entropy token pass while keeping all named secret patterns. */
  skipEntropy?: boolean;
}

/** Scrubs secrets from `text`, replacing each match with `[segredo:<tipo>]`. */
export function scrubSecrets(text: string, options?: ScrubSecretsOptions): string {
  if (!text) return text;
  let out = text;
  if (out.includes('-----BEGIN')) out = out.replace(PRIVATE_KEY_RE, '[segredo:private_key]');
  if (out.includes('://')) out = out.replace(URL_AUTH_RE, (_m, proto: string, _u: string, pass: string) =>
    pass.startsWith('[segredo:') ? _m : `${proto}[segredo:url_auth]@`);
  if (out.includes('eyJ')) out = out.replace(JWT_RE, '[segredo:jwt]');
  if (out.includes('xox') || out.includes('xapp-')) out = out.replace(SLACK_RE, '[segredo:slack]');
  if (out.includes('gh') || out.includes('github_pat_')) out = out.replace(GITHUB_RE, '[segredo:github]');
  if (out.includes('sntry')) out = out.replace(SENTRY_RE, '[segredo:api_key]');
  if (out.includes('AKIA') || out.includes('ASIA') || out.includes('AROA') || out.includes('AIDA')) out = out.replace(AWS_RE, '[segredo:aws]');
  if (out.includes('AIza')) out = out.replace(GOOGLE_API_RE, '[segredo:api_key]');
  if (out.includes('sk-') || out.includes('sk_') || out.includes('rk_')) {
    out = out.replace(SK_KEY_RE, token => isLikelySkKey(token) ? '[segredo:api_key]' : token);
  }
  if (/aact_|whsec_|\bre_/.test(out)) out = out.replace(PAYMENT_RE, '[segredo:api_key]');
  if (/bearer/i.test(out)) {
    out = out.replace(BEARER_RE, (full, prefix: string, token: string) =>
      token.startsWith('[segredo:') ? full : `${prefix}[segredo:bearer]`);
  }
  if (out.includes('Basic')) {
    out = out.replace(BASIC_RE, (full, prefix: string, token: string) =>
      /\d|[+/=]/.test(token) ? `${prefix}[segredo:bearer]` : full);
  }
  if (out.includes('=')) {
    out = out.replace(ENV_LINE_RE, (full, prefix: string, key: string, eq: string, rawVal: string) => {
      if (IGNORED_ENV_KEYS.has(key) || NON_SECRET_ENV_SUFFIX_RE.test(key) || !SENSITIVE_ENV_KEY_RE.test(key)) return full;
      const val = rawVal.replace(/[ \t]+#.*$/, '').trim();
      if (isPlaceholderOrPath(val)) return full;
      return `${prefix}${key}${eq}[segredo:env]`;
    });
  }
  out = out.replace(KV_SECRET_RE, (full, prefix: string, val: string, suffix: string) => {
    if (val.startsWith('[segredo:') || UUID_RE.test(val) || PLACEHOLDER_VALUE_RE.test(val)) return full;
    return `${prefix}[segredo:api_key]${suffix}`;
  });
  return options?.skipEntropy ? out : scrubEntropy(out);
}

const DEFAULT_SCAN_CHUNK_BYTES = 256 * 1024;
const DEFAULT_SCAN_OVERLAP_BYTES = 8 * 1024;
const DEFAULT_MAX_PEM_BUFFER_BYTES = 64 * 1024;

function hasPrivateKey(text: string): boolean {
  if (!text.includes('-----BEGIN')) return false;
  PRIVATE_KEY_RE.lastIndex = 0;
  return PRIVATE_KEY_RE.test(text);
}

function hasNamedSecret(text: string, options?: { startsMidLine?: boolean; skipPrivateKey?: boolean }): boolean {
  if (!text) return false;
  if (!options?.skipPrivateKey && hasPrivateKey(text)) return true;
  if (text.includes('://')) {
    URL_AUTH_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = URL_AUTH_RE.exec(text)) !== null;) {
      if (!match[3]!.startsWith('[segredo:') && match[0] !== `${match[1]}[segredo:url_auth]@`) return true;
    }
  }
  if (text.includes('eyJ')) {
    JWT_RE.lastIndex = 0;
    if (JWT_RE.test(text)) return true;
  }
  if (text.includes('xox') || text.includes('xapp-')) {
    SLACK_RE.lastIndex = 0;
    if (SLACK_RE.test(text)) return true;
  }
  if (text.includes('gh') || text.includes('github_pat_')) {
    GITHUB_RE.lastIndex = 0;
    if (GITHUB_RE.test(text)) return true;
  }
  if (text.includes('sntry')) {
    SENTRY_RE.lastIndex = 0;
    if (SENTRY_RE.test(text)) return true;
  }
  if (text.includes('AKIA') || text.includes('ASIA') || text.includes('AROA') || text.includes('AIDA')) {
    AWS_RE.lastIndex = 0;
    if (AWS_RE.test(text)) return true;
  }
  if (text.includes('AIza')) {
    GOOGLE_API_RE.lastIndex = 0;
    if (GOOGLE_API_RE.test(text)) return true;
  }
  if (text.includes('sk-') || text.includes('sk_') || text.includes('rk_')) {
    SK_KEY_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = SK_KEY_RE.exec(text)) !== null;) {
      if (isLikelySkKey(match[0])) return true;
    }
  }
  if (/aact_|whsec_|\bre_/.test(text)) {
    PAYMENT_RE.lastIndex = 0;
    if (PAYMENT_RE.test(text)) return true;
  }
  if (/bearer/i.test(text)) {
    BEARER_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = BEARER_RE.exec(text)) !== null;) {
      if (!match[2]!.startsWith('[segredo:')) return true;
    }
  }
  if (text.includes('Basic')) {
    BASIC_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = BASIC_RE.exec(text)) !== null;) {
      if (/\d|[+/=]/.test(match[2]!)) return true;
    }
  }
  if (text.includes('=')) {
    ENV_LINE_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = ENV_LINE_RE.exec(text)) !== null;) {
      if (options?.startsMidLine && match.index === 0) continue;
      const key = match[2]!;
      if (IGNORED_ENV_KEYS.has(key) || NON_SECRET_ENV_SUFFIX_RE.test(key) || !SENSITIVE_ENV_KEY_RE.test(key)) continue;
      const val = match[4]!.replace(/[ \t]+#.*$/, '').trim();
      if (isPlaceholderOrPath(val)) continue;
      return true;
    }
  }
  if (text.includes(':') || text.includes('=')) {
    KV_SECRET_RE.lastIndex = 0;
    for (let match: RegExpExecArray | null; (match = KV_SECRET_RE.exec(text)) !== null;) {
      const val = match[2]!;
      if (val.startsWith('[segredo:') || UUID_RE.test(val) || PLACEHOLDER_VALUE_RE.test(val)) continue;
      return true;
    }
  }
  return false;
}

function hasEntropySecret(text: string): boolean {
  if (!text) return false;
  let excluded: Array<[number, number]> | null = null;
  let spanCursor = 0;

  ENTROPY_TOKEN_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = ENTROPY_TOKEN_RE.exec(text)) !== null;) {
    const token = match[0];
    if (!isEntropyCandidate(token)) continue;
    const offset = match.index;
    const end = offset + token.length;
    const prev = offset > 0 ? text[offset - 1] : '';
    const next = end < text.length ? text[end] : '';
    if (prev === '/' || prev === '\\' || prev === '.' || prev === '@') continue;
    if (next === '/' || next === '\\') continue;
    if (next === '.' && FILE_EXT_RE.test(text.slice(end, end + 12))) continue;
    const classes = secretCharClasses(token);
    if (!classes) continue;
    if (excluded === null) {
      const rawExcluded: Array<[number, number]> = [];
      if (text.includes('://')) collectSpans(text, URL_SPAN_RE, rawExcluded);
      if (text.includes('/') || text.includes('\\')) collectSpans(text, PATH_SPAN_RE, rawExcluded);
      excluded = normalizeSpans(rawExcluded);
    }
    if (excluded.length) {
      while (spanCursor < excluded.length && excluded[spanCursor]![1] < end) spanCursor++;
      if (spanCursor < excluded.length && excluded[spanCursor]![0] <= offset) continue;
    }
    const threshold = classes >= 3 ? 3.8 : 4.1;
    if (shannonEntropy(token) >= threshold) return true;
  }
  return false;
}

/** Returns true when `text` contains any secret that `scrubSecrets` would redact, stopping on the first match without allocating replacements. */
export function hasSecret(text: string, options?: ScrubSecretsOptions): boolean {
  if (!text) return false;
  if (hasNamedSecret(text)) return true;
  return options?.skipEntropy ? false : hasEntropySecret(text);
}

/** Options for chunked streaming secret scans. */
export interface StreamSecretScanOptions {
  /** Number of bytes read per chunk (default: 256 KiB). */
  chunkSize?: number;
  /** Overlap tail kept between adjacent chunks for single-line secrets (default: 8 KiB). */
  overlapBytes?: number;
  /** Maximum bytes buffered while tracking a multi-line PEM private key block (default: 64 KiB). */
  maxPemBytes?: number;
  /** Optional hard cap on bytes scanned; stops reading once exceeded. */
  maxBytes?: number;
}

/** Result of a chunked streaming secret scan. */
export interface StreamSecretScanResult {
  /** True when a named secret or (for NUL-free inputs) a high-entropy secret was detected. */
  hasSecret: boolean;
  /** Total bytes read before stopping (either full length, early secret match, or maxBytes + 1). */
  bytesRead: number;
  /** True if any NUL byte (`0x00`) was observed in the scanned bytes. */
  hasNul: boolean;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function splitScanWindow(
  combined: string,
  overlapBytes: number,
  startsMidLine: boolean,
): { scanSlice: string; nextTail: string; nextStartsMidLine: boolean } {
  const lastNl = combined.lastIndexOf('\n');
  if (lastNl >= 0 && combined.length - (lastNl + 1) <= overlapBytes) {
    return {
      scanSlice: combined.slice(0, lastNl + 1),
      nextTail: combined.slice(lastNl + 1),
      nextStartsMidLine: false,
    };
  }
  const guard = Math.min(1024, Math.floor(overlapBytes / 2));
  if (combined.length <= guard) {
    return { scanSlice: '', nextTail: combined, nextStartsMidLine: startsMidLine };
  }
  const scanSlice = combined.slice(0, combined.length - guard);
  const tailStart = Math.max(0, combined.length - overlapBytes);
  const nextStartsMidLine = tailStart > 0 ? combined[tailStart - 1] !== '\n' : startsMidLine;
  return {
    scanSlice,
    nextTail: combined.slice(tailStart),
    nextStartsMidLine,
  };
}

function updatePemBuffer(
  pemBuffer: string | null,
  combined: string,
  chunkText: string,
  maxPemBytes: number,
): { matched: boolean; pemBuffer: string | null } {
  let nextPem = pemBuffer;
  if (nextPem !== null) {
    const remaining = maxPemBytes - nextPem.length;
    if (remaining > 0) {
      nextPem += chunkText.slice(0, remaining);
      if (nextPem.includes('-----END') && hasPrivateKey(nextPem)) return { matched: true, pemBuffer: null };
    }
    if (nextPem.length >= maxPemBytes) nextPem = null;
  }
  if (combined.includes('-----BEGIN')) {
    if (combined.includes('-----END') && hasPrivateKey(combined)) return { matched: true, pemBuffer: null };
    if (nextPem === null) {
      const start = combined.lastIndexOf('-----BEGIN');
      const candidate = combined.slice(start);
      nextPem = candidate.length < maxPemBytes ? candidate : null;
    }
  }
  return { matched: false, pemBuffer: nextPem };
}

/** Streams an open `FileHandle` in bounded chunks, yielding between chunks and running a chunked entropy pass only if no NUL byte or named secret was found. */
export async function scanFileHandleForSecrets(
  handle: FileHandle,
  options: StreamSecretScanOptions = {},
): Promise<StreamSecretScanResult> {
  const chunkSize = Math.max(64, Math.floor(options.chunkSize ?? DEFAULT_SCAN_CHUNK_BYTES));
  const overlapBytes = Math.max(64, Math.floor(options.overlapBytes ?? DEFAULT_SCAN_OVERLAP_BYTES));
  const maxPemBytes = Math.max(256, Math.floor(options.maxPemBytes ?? DEFAULT_MAX_PEM_BUFFER_BYTES));
  const maxBytes = options.maxBytes;

  const buffer = Buffer.allocUnsafe(chunkSize);
  let position = 0;
  let hasNul = false;
  let tail = '';
  let startsMidLine = false;
  let pemBuffer: string | null = null;

  while (true) {
    const remaining = maxBytes !== undefined ? maxBytes + 1 - position : chunkSize;
    if (remaining <= 0) break;
    const toRead = Math.min(chunkSize, remaining);
    const { bytesRead } = await handle.read(buffer, 0, toRead, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const slice = buffer.subarray(0, bytesRead);
    if (!hasNul && slice.includes(0)) hasNul = true;
    const chunkText = slice.toString('latin1');
    const combined = tail + chunkText;
    const pemCheck = updatePemBuffer(pemBuffer, combined, chunkText, maxPemBytes);
    if (pemCheck.matched) return { hasSecret: true, bytesRead: position, hasNul };
    pemBuffer = pemCheck.pemBuffer;

    const { scanSlice, nextTail, nextStartsMidLine } = splitScanWindow(combined, overlapBytes, startsMidLine);
    if (scanSlice && hasNamedSecret(scanSlice, { startsMidLine, skipPrivateKey: true })) {
      return { hasSecret: true, bytesRead: position, hasNul };
    }
    tail = nextTail;
    startsMidLine = nextStartsMidLine;
    await yieldToEventLoop();
  }

  if (tail && hasNamedSecret(tail, { startsMidLine, skipPrivateKey: true })) {
    return { hasSecret: true, bytesRead: position, hasNul };
  }

  if (!hasNul && position > 0 && (maxBytes === undefined || position <= maxBytes)) {
    let entropyPos = 0;
    let entropyTail = '';
    let entropyStartsMidLine = false;
    while (entropyPos < position) {
      const toRead = Math.min(chunkSize, position - entropyPos);
      const { bytesRead } = await handle.read(buffer, 0, toRead, entropyPos);
      if (bytesRead === 0) break;
      entropyPos += bytesRead;
      const chunkText = buffer.subarray(0, bytesRead).toString('latin1');
      const combined = entropyTail + chunkText;
      const { scanSlice, nextTail, nextStartsMidLine } = splitScanWindow(combined, overlapBytes, entropyStartsMidLine);
      if (scanSlice && hasEntropySecret(scanSlice)) {
        return { hasSecret: true, bytesRead: position, hasNul: false };
      }
      entropyTail = nextTail;
      entropyStartsMidLine = nextStartsMidLine;
      await yieldToEventLoop();
    }
    if (entropyTail && hasEntropySecret(entropyTail)) {
      return { hasSecret: true, bytesRead: position, hasNul: false };
    }
  }

  return { hasSecret: false, bytesRead: position, hasNul };
}

/** Streams a byte iterable in bounded chunks, yielding between chunks and honoring full-stream NUL-byte semantics for entropy scanning. */
export async function scanStreamForSecrets(
  chunks: AsyncIterable<Uint8Array>,
  options: StreamSecretScanOptions = {},
): Promise<StreamSecretScanResult> {
  const chunkSize = Math.max(64, Math.floor(options.chunkSize ?? DEFAULT_SCAN_CHUNK_BYTES));
  const overlapBytes = Math.max(64, Math.floor(options.overlapBytes ?? DEFAULT_SCAN_OVERLAP_BYTES));
  const maxPemBytes = Math.max(256, Math.floor(options.maxPemBytes ?? DEFAULT_MAX_PEM_BUFFER_BYTES));
  const maxBytes = options.maxBytes;

  let totalRead = 0;
  let hasNul = false;
  let hasEntropyMatch = false;
  let tail = '';
  let startsMidLine = false;
  let pemBuffer: string | null = null;

  for await (const rawChunk of chunks) {
    let offset = 0;
    while (offset < rawChunk.length) {
      const remaining = maxBytes !== undefined ? maxBytes + 1 - totalRead : chunkSize;
      if (remaining <= 0) return { hasSecret: !hasNul && hasEntropyMatch, bytesRead: totalRead, hasNul };
      const take = Math.min(chunkSize, remaining, rawChunk.length - offset);
      const slice = Buffer.from(rawChunk.buffer, rawChunk.byteOffset + offset, take);
      offset += take;
      totalRead += take;

      if (!hasNul && slice.includes(0)) hasNul = true;
      const chunkText = slice.toString('latin1');
      const combined = tail + chunkText;
      const pemCheck = updatePemBuffer(pemBuffer, combined, chunkText, maxPemBytes);
      if (pemCheck.matched) return { hasSecret: true, bytesRead: totalRead, hasNul };
      pemBuffer = pemCheck.pemBuffer;

      const { scanSlice, nextTail, nextStartsMidLine } = splitScanWindow(combined, overlapBytes, startsMidLine);
      if (scanSlice) {
        if (hasNamedSecret(scanSlice, { startsMidLine, skipPrivateKey: true })) {
          return { hasSecret: true, bytesRead: totalRead, hasNul };
        }
        if (!hasNul && !hasEntropyMatch && hasEntropySecret(scanSlice)) {
          hasEntropyMatch = true;
        }
      }
      tail = nextTail;
      startsMidLine = nextStartsMidLine;
      await yieldToEventLoop();
    }
  }

  if (tail) {
    if (hasNamedSecret(tail, { startsMidLine, skipPrivateKey: true })) {
      return { hasSecret: true, bytesRead: totalRead, hasNul };
    }
    if (!hasNul && !hasEntropyMatch && hasEntropySecret(tail)) {
      hasEntropyMatch = true;
    }
  }

  return { hasSecret: !hasNul && hasEntropyMatch, bytesRead: totalRead, hasNul };
}
