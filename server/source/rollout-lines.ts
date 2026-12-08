import { createReadStream } from 'node:fs';

/** Read complete lines with byte offsets for incremental rollout readers. */
export async function* completeRolloutLines(
  file: string,
  start: number,
  size: number,
  maxBytes: number,
  signal?: AbortSignal,
) {
  if (start >= size) return;
  const input = createReadStream(file, { start, end: size - 1, signal });
  let parts: Buffer[] = [],
    bytes = 0,
    offset = start,
    skipped = false;
  const take = (part: Buffer) => {
    bytes += part.length;
    if (bytes > maxBytes) {
      parts = [];
      skipped = true;
    } else if (!skipped && part.length) parts.push(part);
  };
  try {
    for await (const raw of input) {
      const chunk = raw as Buffer;
      let from = 0,
        end: number;
      while ((end = chunk.indexOf(10, from)) !== -1) {
        take(chunk.subarray(from, end));
        const next = offset + bytes + 1;
        yield {
          line: skipped ? '' : Buffer.concat(parts, bytes).toString('utf8'),
          offset,
          bytes,
          next,
        };
        offset = next;
        parts = [];
        bytes = 0;
        skipped = false;
        from = end + 1;
      }
      take(chunk.subarray(from));
    }
    // A trailing partial record is retried from the last complete newline on the next refresh.
  } finally {
    input.destroy();
  }
}
