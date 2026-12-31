import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { FilesID, ImpID, Stop } from '../../../core/tables/types';
import type { TrustedIssuer } from '../trust/types';
import { BlobRefusedError } from './blob-refused-error';
import { readWholeBlob } from './read-whole-blob';
import { requirePeerAnswer } from './require-peer-answer';
import type { MoveIndex, MovedBlob, MovedFiles, ReceiveTicket, ReceiverDeps } from './types';

type FetchDeps = Pick<ReceiverDeps, 'files' | 'disks' | 'imps' | 'peers' | 'buildHolder' | 'wait'>;

interface Fetch {
  readonly row: ReceiveTicket;
  readonly peer: TrustedIssuer;
  readonly signal: Stop;
}

// Brings the files of a move over, oldest first, each one written on a copy of the one before it.
// What is already here is found by its ID, and stays.
export function createFilesFetch(deps: FetchDeps) {
  const openBlob = (fetch: Fetch, blob: MovedBlob) =>
    readWholeBlob(
      blob,
      {
        open: async (fromByte) => {
          const file = { ticket: fetch.row.id, digest: blob.digest, fromByte };

          const body = await deps.peers.readPeer(fetch.peer, file, fetch.signal);

          return requirePeerAnswer(body);
        },
        wait: deps.wait,
      },
      fetch.signal,
    );

  const writeBlocks = async (
    body: AsyncIterable<Uint8Array>,
    path: string,
    bytes: number,
  ): Promise<void> => {
    const refused = await deps.disks.writeBlocks(body, path, bytes);

    if (refused !== null) {
      throw new BlobRefusedError(refused);
    }
  };

  const createDisk = async (
    fetch: Fetch,
    moved: MovedFiles,
    base: FilesID | null,
  ): Promise<Refused | null> => {
    const [disk] = moved.blobs;

    invariant(disk, 'the index names a disk');

    const created = await deps.files.createFiles(
      {
        kind: moved.kind,
        id: toTagged<FilesID>(moved.id),
        hold: { holder: deps.buildHolder(fetch.row.id) },
        createdAtMs: moved.createdAtMs,
        roomBytes: disk.bytes,
        ...(moved.digest !== null && { digest: moved.digest }),
        ...(base !== null && { base }),
        ...(moved.origin !== null && {
          origin: toTagged<ImpID>(moved.origin),
          wasPending: moved.wasPending,
        }),
      },
      (paths) => writeBlocks(openBlob(fetch, disk), paths.disk, moved.diskBytes),
    );

    return isRefused(created) ? created : null;
  };

  const createMemory = (
    fetch: Fetch,
    moved: MovedFiles,
    systemDrive: MoveIndex['systemDrive'],
  ): Promise<Refused | null> => {
    const [, memory, state] = moved.blobs;
    const saved = moved.memory;

    if (saved === null || memory === undefined || state === undefined || systemDrive === null) {
      const refused = buildRefused(
        'BAD_REQUEST',
        'the imp sleeps, and its index lacks the memory or the system drive',
      );

      return Promise.resolve(refused);
    }

    return deps.imps.createMemory(
      {
        ticket: fetch.row.id,
        impID: toTagged<ImpID>(fetch.row.impID),
        notes: saved.notes,
        systemDrive: systemDrive.digest,
        roomBytes: memory.bytes + state.bytes + systemDrive.bytes,
      },
      async (paths) => {
        if (paths.systemDrive !== null) {
          await deps.disks.writeFile(openBlob(fetch, systemDrive), paths.systemDrive);
        }

        if (paths.files !== null) {
          await writeBlocks(openBlob(fetch, memory), paths.files.memory, saved.bytes);

          await deps.disks.writeFile(openBlob(fetch, state), paths.files.state);
        }
      },
    );
  };

  const createAll = async (fetch: Fetch, index: MoveIndex): Promise<Refused | null> => {
    let base: FilesID | null = null;

    for (const moved of index.files) {
      const refused = await createDisk(fetch, moved, base);

      if (refused !== null) {
        return refused;
      }

      base = toTagged<FilesID>(moved.id);
    }

    const last = index.files.at(-1);

    return index.start === 'sleeping' && last !== undefined
      ? createMemory(fetch, last, index.systemDrive)
      : null;
  };

  return async (fetch: Fetch, index: MoveIndex): Promise<Refused | null> => {
    try {
      return await createAll(fetch, index);
    } catch (error) {
      if (error instanceof BlobRefusedError) {
        return error.refused;
      }

      throw error;
    }
  };
}
