import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Stop } from '../../../core/tables/types';
import { BlobRefusedError } from './blob-refused-error';
import { pickRetryWaitMs } from './pick-retry-wait-ms';
import type { MovedBlob, Wait } from './types';

// How often in a row a read may bring no byte before it fails. With the waits between them that is
// about four minutes, so a source that restarts costs none of the bytes that are here.
const EMPTY_READS = 10;

interface BlobSource {
  readonly open: (fromByte: number) => Promise<ReadableStream<Uint8Array> | Refused>;
  readonly wait: Wait;
}

// The bytes of a blob, which goes on from where a cut read stopped. It ends with a refusal when the
// bytes, once all of them have passed, aren't the ones that the digest names: whoever takes them
// keeps nothing until the end.
export async function* readWholeBlob(
  blob: MovedBlob,
  source: BlobSource,
  signal: Stop,
): AsyncGenerator<Uint8Array, void, undefined> {
  const hasher = new Bun.CryptoHasher('sha256');

  let readBytes = 0;
  let emptyReads = 0;

  while (readBytes < blob.bytes) {
    const before = readBytes;

    let failure: unknown = new Error(`the read of ${blob.digest} ended early`);

    try {
      const body = await source.open(readBytes);

      if (isRefused(body)) {
        throw new BlobRefusedError(body);
      }

      for await (const chunk of body) {
        readBytes += chunk.byteLength;

        if (readBytes > blob.bytes) {
          throw buildDiffers(`${blob.digest} runs past its ${String(blob.bytes)} bytes`);
        }

        hasher.update(chunk);
        yield chunk;
      }
    } catch (error) {
      if (error instanceof BlobRefusedError) {
        throw error;
      }

      failure = error;
    }

    signal.throwIfAborted();

    emptyReads = readBytes === before ? emptyReads + 1 : 0;

    if (emptyReads === EMPTY_READS) {
      throw failure;
    }

    if (emptyReads > 0) {
      const waitMs = pickRetryWaitMs(emptyReads - 1);

      await source.wait(waitMs, signal);
    }
  }

  if (`sha256:${hasher.digest('hex')}` !== blob.digest) {
    throw buildDiffers(`the bytes that arrived don't match ${blob.digest}`);
  }
}

// The source works the bytes out from its files each time, so it would send the same ones again.
function buildDiffers(message: string): BlobRefusedError {
  const refused = buildRefused('FILES_DIFFER', message);

  return new BlobRefusedError(refused);
}
