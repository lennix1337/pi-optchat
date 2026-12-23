/** A closed shell heredoc body together with the command segment that reads it. */
export interface HeredocEntry {
  command: string;
  delimiter: string;
  stripTabs: boolean;
  body: string;
}

/** Result of scanning shell text for quote- and comment-aware heredocs. */
export interface ShellHeredocScan {
  text: string;
  heredocs: HeredocEntry[];
}

type QuoteState = '' | "'" | '"' | "$'";

interface PendingHeredoc {
  command: string;
  delimiter: string;
  stripTabs: boolean;
  lineIndex: number;
  start: number;
  end: number;
  segmentDone: boolean;
}

const WORD_START_BEFORE = /[\s;|&()]/;
const DELIMITER_STOP = /[\s;|&<>()]/;

function isCommentStart(line: string, index: number) {
  return index === 0 || WORD_START_BEFORE.test(line[index - 1]);
}

function parseHeredocOperator(line: string, start: number): { delimiter: string; stripTabs: boolean; end: number } | undefined {
  let pos = start + 2;
  let stripTabs = false;
  if (line[pos] === '-') {
    stripTabs = true;
    pos++;
  }
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++;
  if (pos >= line.length || DELIMITER_STOP.test(line[pos]) || line[pos] === '#') return undefined;

  let delimiter = '';
  while (pos < line.length) {
    const ch = line[pos];
    if (DELIMITER_STOP.test(ch)) break;
    if (ch === "'") {
      const close = line.indexOf("'", pos + 1);
      if (close < 0) return undefined;
      delimiter += line.slice(pos + 1, close);
      pos = close + 1;
      continue;
    }
    if (ch === '"') {
      pos++;
      let closed = false;
      while (pos < line.length) {
        const inner = line[pos];
        if (inner === '\\' && pos + 1 < line.length) {
          const next = line[pos + 1];
          delimiter += next === '"' || next === '\\' || next === '$' || next === '`' ? next : inner + next;
          pos += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          pos++;
          break;
        }
        delimiter += inner;
        pos++;
      }
      if (!closed) return undefined;
      continue;
    }
    if (ch === '\\') {
      if (pos + 1 >= line.length) return undefined;
      delimiter += line[pos + 1];
      pos += 2;
      continue;
    }
    delimiter += ch;
    pos++;
  }
  return delimiter.length > 0 ? { delimiter, stripTabs, end: pos } : undefined;
}

function stripConsumedSpans(line: string, spans: { start: number; end: number }[]) {
  if (!spans.length) return line;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const span of sorted) {
    out += line.slice(cursor, span.start);
    cursor = span.end;
  }
  return out + line.slice(cursor);
}

/**
 * Scans shell text for `<<` and `<<-` heredocs outside single quotes, ANSI-C quotes, double quotes,
 * backslash escapes, and `#` comments. Multiple heredocs on one line are consumed in order with strict
 * delimiter matching (tab-only stripping for `<<-`). Unclosed or ambiguous heredocs fail closed by
 * leaving remaining lines visible in `text`.
 */
export function scanShellHeredocs(text: string): ShellHeredocScan {
  const lines = text.split('\n');
  const keptLines: string[] = [];
  const consumedSpans = new Map<number, { start: number; end: number }[]>();
  const heredocs: HeredocEntry[] = [];
  let quote: QuoteState = '';
  let segment = '';
  const pending: PendingHeredoc[] = [];

  const finalizeSegment = () => {
    const command = segment.trim();
    for (const item of pending) {
      if (!item.segmentDone) {
        item.command = command;
        item.segmentDone = true;
      }
    }
    segment = '';
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const keptIndex = keptLines.length;
    keptLines.push(raw);
    let lineContinued = false;

    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (quote === "'") {
        segment += c;
        if (c === "'") quote = '';
        continue;
      }
      if (quote === "$'") {
        if (c === '\\' && j + 1 < line.length) {
          segment += c + line[++j];
          continue;
        }
        segment += c;
        if (c === "'") quote = '';
        continue;
      }
      if (quote === '"') {
        if (c === '\\') {
          if (j + 1 < line.length) {
            segment += c + line[++j];
          } else {
            lineContinued = true;
            segment += c;
          }
          continue;
        }
        segment += c;
        if (c === '"') quote = '';
        continue;
      }

      if (c === '\\') {
        if (j + 1 < line.length) {
          segment += c + line[++j];
        } else {
          lineContinued = true;
          segment += c;
        }
        continue;
      }
      if (c === '$' && line[j + 1] === "'") {
        quote = "$'";
        segment += "$'";
        j++;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        segment += c;
        continue;
      }
      if (c === '#' && isCommentStart(line, j)) break;
      if (c === '<' && line[j + 1] === '<') {
        if (line[j + 2] === '<') {
          while (j < line.length && line[j] === '<') {
            segment += '<';
            j++;
          }
          j--;
          continue;
        }
        const parsed = parseHeredocOperator(line, j);
        if (parsed) {
          segment += line.slice(j, parsed.end);
          pending.push({
            command: '',
            delimiter: parsed.delimiter,
            stripTabs: parsed.stripTabs,
            lineIndex: keptIndex,
            start: j,
            end: parsed.end,
            segmentDone: false,
          });
          j = parsed.end - 1;
          continue;
        }
        segment += '<<';
        j++;
        continue;
      }
      if (c === ';' || c === '|') {
        finalizeSegment();
        if (line[j + 1] === c || (c === '|' && line[j + 1] === '&')) j++;
        continue;
      }
      if (c === '&') {
        const isRedirect = (j > 0 && (line[j - 1] === '>' || line[j - 1] === '<')) || line[j + 1] === '>';
        if (isRedirect) {
          segment += c;
          continue;
        }
        finalizeSegment();
        if (line[j + 1] === '&') j++;
        continue;
      }
      segment += c;
    }

    if (quote !== '') {
      pending.length = 0;
      segment += '\n';
      continue;
    }
    if (lineContinued) continue;

    finalizeSegment();
    if (!pending.length) continue;

    let cursor = i + 1;
    for (const item of pending) {
      let closeIndex = -1;
      for (let k = cursor; k < lines.length; k++) {
        const candidateRaw = lines[k];
        const candidate = candidateRaw.endsWith('\r') ? candidateRaw.slice(0, -1) : candidateRaw;
        const normalized = item.stripTabs ? candidate.replace(/^\t+/, '') : candidate;
        if (normalized === item.delimiter) {
          closeIndex = k;
          break;
        }
      }
      if (closeIndex < 0) break;
      heredocs.push({
        command: item.command,
        delimiter: item.delimiter,
        stripTabs: item.stripTabs,
        body: lines.slice(cursor, closeIndex).join('\n'),
      });
      const spans = consumedSpans.get(item.lineIndex) ?? [];
      spans.push({ start: item.start, end: item.end });
      consumedSpans.set(item.lineIndex, spans);
      cursor = closeIndex + 1;
    }
    pending.length = 0;
    i = cursor - 1;
  }

  for (const [lineIndex, spans] of consumedSpans) {
    keptLines[lineIndex] = stripConsumedSpans(keptLines[lineIndex], spans);
  }
  return { text: keptLines.join('\n'), heredocs };
}

/** Returns shell text with closed heredoc bodies removed while keeping unclosed or ambiguous lines visible. */
export function stripHeredocBodies(text: string): string {
  return scanShellHeredocs(text).text;
}
