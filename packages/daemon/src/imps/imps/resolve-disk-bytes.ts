import invariant from 'tiny-invariant';
import type { ImageRecord } from '../../platform/db/create-image';
import { MIB, buildDiskTooSmallError, readFileBytes } from './grow-disk-file';
import type { ImpHost, ImpVms } from './imp-context';

// The length of a new imp's disk: the one asked for, or the host's default, and never less than
// the image's filesystem. A disk that the caller prepares, or a memory fork's, takes what was asked.
export async function resolveDiskBytes(
  context: ImpHost & ImpVms,
  input: Readonly<{ diskMib?: number | undefined; prepareDisk?: unknown; memoryFork?: unknown }>,
  image: ImageRecord | null,
): Promise<number | undefined> {
  const requested = input.diskMib === undefined ? undefined : input.diskMib * MIB;

  if (input.prepareDisk !== undefined || input.memoryFork !== undefined) {
    return requested;
  }

  invariant(image !== null, 'an imp of an absent image brings its own disk');

  const diskPath = await context.storage.openPart(image.storageKey, 'disk');

  const floor = readFileBytes(diskPath);

  if (requested !== undefined && requested < floor) {
    const what =
      image.source === 'imp' ? `template ${image.name}'s disk` : "the image's filesystem";

    throw buildDiskTooSmallError(requested, floor, what);
  }

  return requested ?? Math.max(context.config.defaultDiskBytes, floor);
}
