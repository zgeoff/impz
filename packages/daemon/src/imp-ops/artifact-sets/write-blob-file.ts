import { open } from 'node:fs/promises';
import { ArtifactSetError } from './artifact-set-error';
import type { BlobDescriptor } from './types';

interface BlobFile {
  readonly write: (
    data: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ) => Promise<{ readonly bytesWritten: number }>;
  readonly truncate: (length: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

interface WriteBlobOptions {
  readonly signal: AbortSignal;

  // seek over each all-zero 4 KiB block, so the file keeps a hole where the body has zeros
  readonly isSparse: boolean;

  // called with the file offset and length of each write before it lands, a hole's skipped blocks
  // never; a throw stops the write there
  readonly onWrite?: (offset: number, length: number) => void;

  // opens the file for writing; a test passes one whose writes stop short
  readonly openFile?: (path: string) => Promise<BlobFile>;
}

// Streams a blob into a file while hashing it, and refuses a body whose size or digest differs
// from the descriptor's. Every byte of the body is hashed, whether or not the file stores it.
export async function writeBlobFile(
  path: string,
  blob: Readonly<BlobDescriptor>,
  body: ReadableStream<Uint8Array>,
  options: Readonly<WriteBlobOptions>,
): Promise<void> {
  const hasher = new Bun.CryptoHasher('sha256');

  const file = await (options.openFile ?? ((target) => open(target, 'w')))(path);

  let written = 0;

  try {
    const onWrite = options.onWrite ?? (() => {});

    const sink = options.isSparse
      ? createSparseSink(file, onWrite)
      : createDenseSink(file, onWrite);

    for await (const chunk of body) {
      options.signal.throwIfAborted();

      written += chunk.byteLength;

      if (written > blob.sizeBytes) {
        break;
      }

      hasher.update(chunk);

      await sink.write(chunk);
    }

    await sink.finish();
  } finally {
    await file.close();
  }

  const digest = `sha256:${hasher.digest('hex')}`;

  if (written !== blob.sizeBytes || digest !== blob.digest) {
    throw new ArtifactSetError('BLOB_CORRUPT', `${blob.digest} does not match its digest`);
  }
}

const BLOCK_BYTES = 4096;
const ZERO_BLOCK = Buffer.alloc(BLOCK_BYTES);

interface BlobSink {
  readonly write: (chunk: Uint8Array) => Promise<void>;
  readonly finish: () => Promise<void>;
}

// Writes each run of blocks that holds a non-zero byte at its offset, and ends by setting the
// file's length, so a trailing hole is part of the file.
function createSparseSink(
  file: BlobFile,
  onWrite: (offset: number, length: number) => void,
): BlobSink {
  let position = 0;
  let carry = Buffer.alloc(0);

  const writeRun = async (run: Buffer, at: number): Promise<void> => {
    onWrite(at, run.length);

    await writeFully(file, run, at);
  };

  const writeBlocks = async (data: Buffer): Promise<void> => {
    let runStart = -1;

    for (let offset = 0; offset < data.length; offset += BLOCK_BYTES) {
      const block = data.subarray(offset, offset + BLOCK_BYTES);
      const isHole = block.equals(ZERO_BLOCK.subarray(0, block.length));

      if (isHole && runStart !== -1) {
        await writeRun(data.subarray(runStart, offset), position + runStart);

        runStart = -1;
      }

      if (!isHole && runStart === -1) {
        runStart = offset;
      }
    }

    if (runStart !== -1) {
      await writeRun(data.subarray(runStart), position + runStart);
    }

    position += data.length;
  };

  return {
    write: async (chunk) => {
      const data = carry.length === 0 ? Buffer.from(chunk) : Buffer.concat([carry, chunk]);
      const whole = data.length - (data.length % BLOCK_BYTES);

      await writeBlocks(data.subarray(0, whole));

      carry = Buffer.from(data.subarray(whole));
    },
    finish: async () => {
      await writeBlocks(carry);

      carry = Buffer.alloc(0);

      await file.truncate(position);
    },
  };
}

// A write may take fewer bytes than it was given, so it goes on from where the last one stopped.
async function writeFully(
  file: BlobFile,
  data: Uint8Array,
  position: number | null,
): Promise<void> {
  let done = 0;

  while (done < data.length) {
    const at = position === null ? null : position + done;

    const written = await file.write(data, done, data.length - done, at);

    done += written.bytesWritten;
  }
}

function createDenseSink(
  file: BlobFile,
  onWrite: (offset: number, length: number) => void,
): BlobSink {
  let position = 0;

  return {
    write: async (chunk) => {
      onWrite(position, chunk.byteLength);

      position += chunk.byteLength;

      await writeFully(file, chunk, null);
    },
    finish: () => Promise.resolve(),
  };
}
