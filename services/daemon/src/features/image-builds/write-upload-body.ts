import { open } from 'node:fs/promises';
import { ignoreRejection } from '@zgeoff/std';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

// A Content-Length can only lower the limit, because a client can send more than it declared; the
// body's bytes are counted as they come.
export function readUploadLimit(request: Request, maxBytes: number): number | Refused {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);

  if (!Number.isSafeInteger(declared) || declared < 0) {
    return maxBytes;
  }

  return declared > maxBytes ? buildTooLargeRefusal(maxBytes) : declared;
}

interface UploadOptions {
  readonly limitBytes: number;
  readonly maxBytes: number;

  // ends the write, also while the client sends nothing
  readonly signal: AbortSignal;
}

export async function writeUploadBody(
  body: ReadableStream<Uint8Array> | null,
  path: string,
  options: Readonly<UploadOptions>,
): Promise<Refused | null> {
  if (body === null) {
    return buildRefused('BAD_REQUEST', 'the build context is missing: send a tar');
  }

  const file = await open(path, 'wx', 0o600);

  let written = 0;

  try {
    for await (const chunk of readChunks(body, options.signal)) {
      written += chunk.byteLength;

      if (written > options.maxBytes) {
        return buildTooLargeRefusal(options.maxBytes);
      }

      if (written > options.limitBytes) {
        return buildRefused('BAD_REQUEST', 'the body is longer than its Content-Length');
      }

      await file.write(chunk);
    }
  } finally {
    await file.close();
  }

  return written === 0
    ? buildRefused('BAD_REQUEST', 'the build context is empty: send a tar')
    : null;
}

async function* readChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let finished = false;

  // a cancelled body ends the read that waits for it
  const cancelBody = (): void => {
    ignoreRejection(reader.cancel(signal.reason), 'the read fails with the reason of the signal');
  };

  signal.addEventListener('abort', cancelBody, { once: true });

  try {
    for (;;) {
      signal.throwIfAborted();

      const next = await reader.read();

      signal.throwIfAborted();

      if (next.done) {
        finished = true;

        return;
      }

      yield next.value;
    }
  } catch (error) {
    finished = true;
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelBody);

    if (!finished) {
      await reader.cancel();
    }

    reader.releaseLock();
  }
}

function buildTooLargeRefusal(maxBytes: number): Refused {
  const mib = String(Math.floor(maxBytes / 1024 ** 2));

  return buildRefused(
    'PAYLOAD_TOO_LARGE',
    `the build context is larger than the limit, ${mib} MiB (IMP_BUILD_CONTEXT_MAX_MIB)`,
  );
}
