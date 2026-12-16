import { resolve } from 'node:path';
import { listContextEntries } from '@impz/local-tar';
import { readContextDigest } from './read-context-digest';
import type { ImageSource, ImageState } from './types';

// True when the next source needs impd to add or build the image again: another ref, another
// kind of source, another Dockerfile, or files that hash differently.
export async function probeSourceChanged(old: ImageState, next: ImageSource): Promise<boolean> {
  if ('ref' in next) {
    return !('ref' in old.source) || old.source.ref !== next.ref;
  }

  const dockerfile = next.build.dockerfile ?? 'Dockerfile';

  if (!('build' in old.source) || (old.source.build.dockerfile ?? 'Dockerfile') !== dockerfile) {
    return true;
  }

  const entries = await listContextEntries(resolve(next.build.context), dockerfile);

  return (await readContextDigest(entries)) !== old.contextDigest;
}
