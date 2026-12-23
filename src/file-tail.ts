import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** The last `bytes` of a text file, from its first whole line. Node cannot hold over 512 MB in one string, and the usage ledger grows without limit. */
export function readTail(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
    const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, start));
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally { closeSync(fd); }
}
