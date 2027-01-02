import type { ImageSource } from '@impz/api';
import invariant from 'tiny-invariant';
import { buildDiskTooSmallRefusal } from '../errors/build-disk-too-small-refusal';
import type { Refused } from '../tables/refused';

const MIB = 1024 * 1024;

interface CreateDiskLimits {
  readonly defaultDiskBytes: number;
  readonly readImageDiskBytes: (storageKey: string) => Promise<number>;
}

interface DiskImage {
  readonly name: string;
  readonly source: ImageSource;
  readonly storageKey: string;
}

// The length of a new imp's disk: the one asked for, or the host's default, and never less than
// the image's filesystem. A disk from other saved files keeps their length.
export async function resolveDiskBytes(
  context: Readonly<CreateDiskLimits>,
  input: Readonly<{
    diskMib?: number | undefined;
    diskFiles?: { readonly diskBytes: number };
  }>,
  image: DiskImage | null,
): Promise<number | Refused> {
  const requested = input.diskMib === undefined ? undefined : input.diskMib * MIB;

  if (input.diskFiles !== undefined) {
    return input.diskFiles.diskBytes;
  }

  invariant(image !== null, 'an imp of an absent image brings its own disk');

  const floor = await context.readImageDiskBytes(image.storageKey);

  if (requested !== undefined && requested < floor) {
    const what =
      image.source === 'imp' ? `template ${image.name}'s disk` : "the image's filesystem";

    return buildDiskTooSmallRefusal(requested, floor, what);
  }

  return requested ?? Math.max(context.defaultDiskBytes, floor);
}
