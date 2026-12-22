import { resolve } from 'node:path';
import type { Image } from '@impz/api';
import type { ImpClient } from '@impz/client';
import { countTarBytes, listContextEntries, writeLocalEntries } from '@impz/local-tar';
import type { LocalEntry } from '@impz/local-tar';
import { ignoreRejection } from '@zgeoff/std';
import { callImpd } from '../impd/call-impd';
import { readImageStream } from '../impd/read-image-stream';
import { readContextDigest } from './read-context-digest';
import type { ImageBuild, ImageInputs } from './types';

export interface PutImage {
  readonly image: Image;
  readonly contextDigest: string | null;
}

// Adds or builds the image under its name, which impd does in place when the name exists, then
// brings its pin to the program's.
export async function putImage(client: ImpClient, inputs: ImageInputs): Promise<PutImage> {
  const source = inputs.source;

  const added =
    'ref' in source
      ? await readRef(client, inputs.name, source.ref)
      : await runBuild(client, inputs.name, source.build);

  const wantsPin = inputs.pinned === true;

  if (added.image.pinned === wantsPin) {
    return { image: added.image, contextDigest: added.digest };
  }

  const image = wantsPin
    ? await callImpd('images.pin', () => client.images.pin({ name: inputs.name }))
    : await callImpd('images.unpin', () => client.images.unpin({ name: inputs.name }));

  return { image, contextDigest: added.digest };
}

async function readRef(
  client: ImpClient,
  name: string,
  ref: string,
): Promise<{ readonly image: Image; readonly digest: null }> {
  const image = await readImageStream(client, { ref, name });

  return { image, digest: null };
}

async function runBuild(
  client: ImpClient,
  name: string,
  build: ImageBuild,
): Promise<{ readonly image: Image; readonly digest: string }> {
  const dockerfile = build.dockerfile ?? 'Dockerfile';

  const entries = await listContextEntries(resolve(build.context), dockerfile);
  const digest = await readContextDigest(entries);
  const size = await countTarBytes(entries);

  const image = await callImpd('images.buildStream', () =>
    client.createImage(name, createContextStream(entries), {
      size,
      ...(build.dockerfile !== undefined && { dockerfile: build.dockerfile }),
    }),
  );

  return { image, digest };
}

function createContextStream(entries: readonly LocalEntry[]): ReadableStream<Uint8Array> {
  const pipe = new TransformStream<Uint8Array, Uint8Array>();

  const writer = pipe.writable.getWriter();

  const send = async (chunk: Uint8Array): Promise<void> => {
    await writer.ready;

    await writer.write(chunk);
  };

  const progress = { add: (): void => {} };

  ignoreRejection(
    (async () => {
      try {
        await writeLocalEntries(entries, send, progress, () => {});

        await writer.close();
      } catch (error) {
        await writer.abort(error);
      }
    })(),
    'the abort carries a failure into the stream that the upload reads',
  );

  return pipe.readable;
}
