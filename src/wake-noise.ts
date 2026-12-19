




function memoryLogHeader(text: string): boolean {
  if (/^OptChat\s+\d{6,}\s+\([^)]*\):/u.test(text)) return true;
  const span = /^\d{1,2}\/\d{1,2}(?:-\d{1,2}\/\d{1,2})?\s+(\d{6,})-(\d+)\s+\(/u.exec(text);
  if (!span) return false;
  const [start, end] = [span[1]!, span[2]!];
  const abbreviated = end.length < start.length;
  let completed = Number(abbreviated ? start.slice(0, start.length - end.length) + end : end);
  if (abbreviated && end.length >= 3 && completed < Number(start)) completed += 10 ** end.length;
  const gap = completed - Number(start);
  return gap >= 0 && gap <= (abbreviated ? 2000 : 8);
}

/**
 * A reply shaped like a memory line: `104704-112 OptChat ...`, `id+n|`, `user: ...; echo: ...`, or the date-and-id-range head the
 * compactor gives merged lines (`15/11 164384-387 OptChat: ...`, 15/11 17:12 wake: the model completed the view's last lines instead
 * of answering), or a line carrying the compactor's own wrapper or its "machine notice, not user words" wording.
 */
export function memoryShapedReply(reply: string): boolean {
  const text = reply.trim();
  return memoryLogHeader(text)
    || /^\d{3,}(?:[-+]\d+)?[|\s]/.test(text)
    || /^(?:user|talk|tool|echo|work|note):\s/.test(text)
    || /^(?:<compaction-line>\s*)?\d{1,2}\/\d{1,2}\s+(?:~?\d{1,2}:\d{2}\s+)?(?:·\s+)?\d{3,}(?:[-+]\d*)?\b/u.test(text)
    || /^\d{1,2}\/\d{1,2}\s+(?:~?\d{1,2}:\d{2}\s+)?(?:·\s+)?[A-Za-z][\w.-]*\s+\d{3,}-\d+\b/u.test(text)
    || /\b\d{3,}\s+'[^']*'\s+UNRESOLVED\b|\(\d{3,}\s+UNRESOLVED\)/u.test(text)
    || /^<compaction-line>/.test(text)
    || /^[ \t]*(?:<\/?compaction(?:-line)?>|Compaction:\s*\d{3,}[-–]\d+|\d{3,}\+\d+\|)/imu.test(text)
    || /^(?:compaction line|linha de compactação)\s+(?:for|para|de)\s+\d{3,}/iu.test(text)
    || /^\d{1,2}\/\d{1,2}\s+(?:~?\d{1,2}:\d{2}\s+)?(?:·\s+)?(?:OptChat\b|wake\b|heartbeat\b)/u.test(text)
    || /\(machine,?\s+(?:notices?,?\s+)?not (?:the )?operator(?:'s)?(?: words)?\)|\(not operator words\)/i.test(text)
    || /\(machine notices?,? not (?:the )?user(?:'s)? words\b/i.test(text);
}

/** A commitment id (`c_022f4e`) restated together with the fact that it waits on the operator: the wake asks him again what he already knows. */
export function reasksPending(text: string): boolean {
  return /\bc_[0-9a-f]{6}\b[^\n]{0,160}\b(?:waiting_operator|awaits?\s+(?:the\s+)?(?:user|operator)|aguarda\b)|\b(?:waiting_operator|aguarda\b)[^\n]{0,160}\bc_[0-9a-f]{6}\b/iu.test(text);
}

/** A wake report that says nothing happened ("nothing new", "nada novo", "sem novidades"), the summary the operator does not want. */
export function nothingNewReply(text: string): boolean {
  return /^(?:nothing new|no news|nada novo|sem novidades|sem mudan[çc]as)\b/iu.test(text.trim());
}

const PARKED = /(?:aguard|esper|retom|quando|assim que|wait|resum|until)[^.\n]{0,80}\b(?:limite(?! de (?:gasto|caractere|token))|cota|quota|rate limit|usage limit)\b[^.\n]{0,40}(?:liber|reset|volt|frees?|lifts?|clears?)/iu;
const SWITCHED = /\b(?:troquei|mudei para|passei para|switched to|moved to)\b/iu;
/** A wake report that parks a mission until a tool limit or quota lifts instead of taking another route to the same result (operator 27/12: "porque a missao em aberto travou?").
 * Judged per clause on purpose: a switch in one clause does not excuse a mission parked in another. */
export function parkedOnLimit(text: string): boolean {
  return text.split(/(?<=[.!?;])\s+|\n+|,\s*(?:mas|but)\s+/u).some(clause => PARKED.test(clause) && !SWITCHED.test(clause));
}
