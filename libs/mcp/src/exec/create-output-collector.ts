import { mergeBytes } from '@impz/shared';

// Dropping the middle loses the least: a build's first error is near the
// head, its summary near the tail.
export interface CappedOutput {
  readonly head: Uint8Array;
  readonly tail: Uint8Array;
  readonly droppedBytes: number;
}

export interface OutputCollector {
  readonly push: (chunk: Uint8Array) => void;
  readonly finish: () => CappedOutput;
}

export function createOutputCollector(maxBytes: number, headBytes: number): OutputCollector {
  const headLimit = Math.min(headBytes, maxBytes);
  const tailLimit = maxBytes - headLimit;

  // Copy into bounded storage. Keeping a view for each byte can retain a whole
  // network buffer per byte while a command waits for its reader.
  let head = new Uint8Array(0);
  let tail = new Uint8Array(0);

  let written = 0;
  let cursor = 0;

  return {
    push: (chunk) => {
      const take = Math.min(chunk.length, Math.max(0, headLimit - written));

      if (take > 0) {
        if (head.length < written + take) {
          const next = new Uint8Array(
            Math.min(headLimit, Math.max(4096, written + take, head.length * 2)),
          );

          next.set(head);

          head = next;
        }

        head.set(chunk.subarray(0, take), written);
      }

      written += chunk.length;

      if (take === chunk.length || tailLimit === 0) {
        return;
      }

      if (tail.length === 0) {
        tail = new Uint8Array(tailLimit);
      }

      const remaining = chunk.subarray(Math.max(take, chunk.length - tailLimit));
      const first = Math.min(remaining.length, tailLimit - cursor);

      tail.set(remaining.subarray(0, first), cursor);
      tail.set(remaining.subarray(first));

      cursor = (cursor + remaining.length) % tailLimit;
    },
    finish: () => {
      const count = Math.min(tailLimit, Math.max(0, written - headLimit));

      const last =
        count === tailLimit
          ? mergeBytes([tail.subarray(cursor), tail.subarray(0, cursor)])
          : tail.slice(0, count);

      return {
        head: head.slice(0, written),
        tail: last,
        droppedBytes: Math.max(0, written - maxBytes),
      };
    },
  };
}

export function formatCappedText(
  output: Readonly<CappedOutput>,
  format: (text: string) => string = (text) => text,
): string {
  const decoder = new TextDecoder();

  if (output.droppedBytes === 0) {
    const text = decoder.decode(mergeBytes([output.head, output.tail]));

    return text.length > 0 ? format(text) : '';
  }

  const headEnd = getHeadEnd(output.head);
  const tailStart = getTailStart(output.tail);
  const head = output.head.subarray(0, headEnd);
  const tail = output.tail.subarray(tailStart);
  const dropped = output.droppedBytes + (output.head.byteLength - headEnd) + tailStart;

  return `${format(decoder.decode(head))}\n[... ${String(dropped)} bytes dropped ...]\n${format(decoder.decode(tail))}`;
}

const MAX_CHARACTER_BYTES = 4;

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function countCharacterBytes(lead: number): number {
  if (lead >= 0xf0) {
    return 4;
  }

  if (lead >= 0xe0) {
    return 3;
  }

  return lead >= 0xc0 ? 2 : 1;
}

export function getHeadEnd(head: Uint8Array): number {
  for (let back = 1; back <= Math.min(MAX_CHARACTER_BYTES, head.byteLength); back++) {
    const start = head.byteLength - back;
    const byte = head[start] ?? 0;

    if (!isContinuation(byte)) {
      return start + countCharacterBytes(byte) > head.byteLength ? start : head.byteLength;
    }
  }

  return head.byteLength;
}

export function getTailStart(tail: Uint8Array): number {
  let start = 0;

  while (
    start < MAX_CHARACTER_BYTES - 1 &&
    start < tail.byteLength &&
    isContinuation(tail[start] ?? 0)
  ) {
    start++;
  }

  return start;
}
