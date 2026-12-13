import { mergeBytes } from '@impz/shared';
import { getHeadEnd } from './create-output-collector';

export async function readOutput(
  stream: ReadableStream<Uint8Array>,
  push: (chunk: Uint8Array) => void,
  combined?: (chunk: Uint8Array) => void,
): Promise<void> {
  let pending: Uint8Array = new Uint8Array(0);

  for await (const chunk of stream) {
    if (combined === undefined) {
      push(chunk);
      continue;
    }

    const bytes = pending.length === 0 ? chunk : mergeBytes([pending, chunk]);
    const end = getHeadEnd(bytes);

    if (end > 0) {
      combined(bytes.subarray(0, end));
    }

    pending = bytes.slice(end);
  }

  if (pending.length > 0) {
    combined?.(pending);
  }
}
