import invariant from 'tiny-invariant';
import type { ImageRecord } from '../../platform/db/create-image';
import { buildDiskTooSmallError } from '../../platform/errors/build-disk-too-small-error';

const MIB = 1024 * 1024;

interface CreateDiskLimits {
  readonly defaultDiskBytes: number;
  readonly readImageDiskBytes: (storageKey: string) => Promise<number>;
}

// The length of a new imp's disk: the one asked for, or the host's default, and never less than
// the image's filesystem. A disk from other saved files keeps their length. One that the caller
// prepares, or a memory fork's, takes what was asked.
export async function resolveDiskBytes(
  context: Readonly<CreateDiskLimits>,
  input: Readonly<{
    diskMib?: number | undefined;
    diskFiles?: { readonly storageKey: string };
    prepareDisk?: unknown;
    memoryFork?: unknown;
  }>,
  image: ImageRecord | null,
): Promise<number | undefined> {
  const requested = input.diskMib === undefined ? undefined : input.diskMib * MIB;

  if (input.diskFiles !== undefined) {
    return requested ?? context.readImageDiskBytes(input.diskFiles.storageKey);
  }

  if (input.prepareDisk !== undefined || input.memoryFork !== undefined) {
    return requested;
  }

  invariant(image !== null, 'an imp of an absent image brings its own disk');

  const floor = await context.readImageDiskBytes(image.storageKey);

  if (requested !== undefined && requested < floor) {
    const what =
      image.source === 'imp' ? `template ${image.name}'s disk` : "the image's filesystem";

    throw buildDiskTooSmallError(requested, floor, what);
  }

  return requested ?? Math.max(context.defaultDiskBytes, floor);
}
