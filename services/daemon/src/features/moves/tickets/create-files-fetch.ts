import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { FilesID, ImpID, Stop } from '../../../core/tables/types';
import type { TrustedIssuer } from '../trust/types';
import { BlobRefusedError } from './blob-refused-error';
import { BLOCKS_FORM } from './constants';
import { readWholeBlob } from './read-whole-blob';
import { requirePeerAnswer } from './require-peer-answer';
import type { MoveIndex, MovedBlob, MovedFiles, ReceiveTicket, ReceiverDeps } from './types';

type FetchDeps = Pick<ReceiverDeps, 'files' | 'disks' | 'imps' | 'peers' | 'buildHolder'>;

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
      async (fromByte) => {
        const file = { ticket: fetch.row.id, digest: blob.digest, fromByte };

        const body = await deps.peers.readPeer(fetch.peer, file, fetch.signal);

        return requirePeerAnswer(body);
      },
      fetch.signal,
    );

  const createDisk = async (
    fetch: Fetch,
    moved: MovedFiles,
    base: FilesID | null,
  ): Promise<Refused | null> => {
    const [disk] = moved.blobs;

    invariant(disk, 'the index names a disk');

    const isStream = moved.form !== BLOCKS_FORM;

    if (isStream && (moved.form !== deps.files.streams?.form || base !== null)) {
      return buildRefused('BAD_REQUEST', `this host takes no files in the form ${moved.form}`);
    }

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
      async (paths) => {
        const body = openBlob(fetch, disk);

        if (!isStream) {
          await deps.disks.writeBlocks(body, paths.disk, moved.diskBytes);

          return;
        }

        invariant(paths.receive, 'a host with a stream form receives streams');

        await paths.receive(
          { output: body, close: () => {} },
          { maxBytes: disk.bytes, diskBytes: moved.diskBytes, signal: fetch.signal },
        );
      },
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
          await deps.disks.writeBlocks(openBlob(fetch, memory), paths.files.memory, saved.bytes);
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
