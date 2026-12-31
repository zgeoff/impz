import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Stop } from '../../../core/tables/types';
import { BlobRefusedError } from './blob-refused-error';
import type { MovedBlob } from './types';

// how often in a row a read may bring no byte before it fails
const EMPTY_READS = 3;

type OpenBlob = (fromByte: number) => Promise<ReadableStream<Uint8Array> | Refused>;

// The bytes of a blob, which goes on from where a cut read stopped. It ends with an error when the
// bytes, once all of them have passed, aren't the ones that the digest names: whoever takes them
// keeps nothing until the end.
export async function* readWholeBlob(
  blob: MovedBlob,
  open: OpenBlob,
  signal: Stop,
): AsyncGenerator<Uint8Array, void, undefined> {
  const hasher = new Bun.CryptoHasher('sha256');

  let readBytes = 0;
  let emptyReads = 0;

  while (readBytes < blob.bytes) {
    const before = readBytes;

    let failure: unknown = new Error(`the read of ${blob.digest} ended early`);

    try {
      const body = await open(readBytes);

      if (isRefused(body)) {
        throw new BlobRefusedError(body);
      }

      for await (const chunk of body) {
        readBytes += chunk.byteLength;

        if (readBytes > blob.bytes) {
          throw new Error(`${blob.digest} runs past its ${String(blob.bytes)} bytes`);
        }

        hasher.update(chunk);
        yield chunk;
      }
    } catch (error) {
      if (error instanceof BlobRefusedError || readBytes > blob.bytes) {
        throw error;
      }

      failure = error;
    }

    signal.throwIfAborted();

    emptyReads = readBytes === before ? emptyReads + 1 : 0;

    if (emptyReads === EMPTY_READS) {
      throw failure;
    }
  }

  if (`sha256:${hasher.digest('hex')}` !== blob.digest) {
    throw new Error(`the bytes that arrived don't match ${blob.digest}`);
  }
}
