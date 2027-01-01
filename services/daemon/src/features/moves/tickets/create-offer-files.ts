import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { FilesID, Json, Stop } from '../../../core/tables/types';
import type {
  DepartedMemory,
  MoveIndex,
  MovedBlob,
  MovedFiles,
  SavedFiles,
  SenderDeps,
} from './types';

type OfferFilesDeps = Pick<SenderDeps, 'files' | 'disks' | 'departures' | 'buildHolder'>;

// Where the bytes of a blob come from. No blob is stored: each read works its bytes out again.
type BlobPlace =
  | { readonly kind: 'disk'; readonly id: FilesID; readonly base: FilesID | null }
  | { readonly kind: 'memory' | 'state' | 'systemDrive' };

interface Offered {
  readonly ticket: string;
  readonly copy: Json;

  // oldest first, and the imp's own disk last
  readonly ids: readonly FilesID[];
  readonly hasMemory: boolean;
}

export interface OfferFiles {
  // reads every byte that the move sends into its digest
  readonly readIndex: (offered: Offered, signal: Stop) => Promise<MoveIndex>;

  // the bytes of a blob from a byte on, or null for one that the index doesn't name
  readonly openBlob: (
    ticket: string,
    index: MoveIndex,
    wanted: Readonly<{ digest: string; fromByte: number }>,
  ) => Promise<AsyncIterable<Uint8Array> | null>;
}

// The files of an imp that leaves, as the other host reads them
export function createOfferFiles(deps: OfferFilesDeps): OfferFiles {
  const requireMemory = async (ticket: string): Promise<DepartedMemory> => {
    const memory = await deps.departures.readMemory(deps.buildHolder(ticket));

    invariant(memory, `the ticket ${ticket} holds the memory that it offers`);

    return memory;
  };

  const openPlace = async (
    ticket: string,
    place: BlobPlace,
  ): Promise<AsyncIterable<Uint8Array>> => {
    if (place.kind === 'disk') {
      return readDisk(deps, place.id, place.base);
    }

    const memory = await requireMemory(ticket);

    return match(place.kind)
      .with('memory', () => deps.disks.readBlocks(null, memory.paths.memory))
      .with('state', () => deps.disks.readFile(memory.paths.state))
      .with('systemDrive', () => deps.disks.readFile(memory.paths.systemDrive))
      .exhaustive();
  };

  const readBlob = async (ticket: string, place: BlobPlace, signal: Stop): Promise<MovedBlob> => {
    const hasher = new Bun.CryptoHasher('sha256');

    let bytes = 0;

    for await (const chunk of await openPlace(ticket, place)) {
      signal.throwIfAborted();
      hasher.update(chunk);

      bytes += chunk.byteLength;
    }

    return { digest: `sha256:${hasher.digest('hex')}`, bytes };
  };

  return {
    readIndex: async (offered, signal) => {
      const ticket = offered.ticket;
      const checkpoints = offered.ids.slice(0, -1);

      // the seal of a checkpoint is its digest on every host; the disk has none until it is one
      await deps.files.sealFiles(checkpoints, signal);

      const files: MovedFiles[] = [];
      let base: FilesID | null = null;

      for (const id of offered.ids) {
        const [saved] = await deps.files.listFiles({ id });

        invariant(saved, `the ticket ${ticket} holds the files that it offers`);

        const disk = await readBlob(ticket, { kind: 'disk', id, base }, signal);

        files.push(buildMovedFiles(saved, disk));

        base = id;
      }

      if (!offered.hasMemory) {
        return { copy: offered.copy, start: 'stopped', files, systemDrive: null };
      }

      const memory = await requireMemory(ticket);
      const pages = await readBlob(ticket, { kind: 'memory' }, signal);
      const state = await readBlob(ticket, { kind: 'state' }, signal);
      const systemDrive = await readBlob(ticket, { kind: 'systemDrive' }, signal);

      const disk = files.pop();

      invariant(disk, `the ticket ${ticket} offers the disk of its imp`);

      files.push({
        ...disk,
        memory: { notes: memory.notes, bytes: memory.memoryBytes },
        blobs: [...disk.blobs, pages, state],
      });

      return { copy: offered.copy, start: 'sleeping', files, systemDrive };
    },
    openBlob: async (ticket, index, wanted) => {
      const place = findPlace(index, wanted.digest);

      if (place === null) {
        return null;
      }

      const body = await openPlace(ticket, place);

      return dropBytes(body, wanted.fromByte);
    },
  };
}

async function* readDisk(
  deps: Pick<OfferFilesDeps, 'files' | 'disks'>,
  id: FilesID,
  base: FilesID | null,
): AsyncGenerator<Uint8Array, void, undefined> {
  const ids = base === null ? [id] : [base, id];

  // the files stay for as long as they are read, whatever ends the ticket
  const opened = await deps.files.openFiles(ids);

  try {
    const path = opened.paths.get(id)?.disk;
    const basePath = base === null ? null : opened.paths.get(base)?.disk;

    invariant(path !== undefined && basePath !== undefined, 'opened files have their paths');
    yield* deps.disks.readBlocks(basePath, path);
  } finally {
    await opened.close();
  }
}

function buildMovedFiles(saved: SavedFiles, disk: MovedBlob): MovedFiles {
  const kind = saved.kind;

  invariant(kind === 'checkpoint' || kind === 'move-disk', `a move sends no files of ${kind}`);

  return {
    id: saved.id,
    kind,
    origin: saved.origin,
    wasPending: saved.wasPending,
    diskBytes: saved.diskBytes,
    createdAtMs: saved.createdAtMs,
    digest: kind === 'checkpoint' ? saved.digest : null,
    memory: null,
    blobs: [disk],
  };
}

function findPlace(index: MoveIndex, digest: string): BlobPlace | null {
  for (const [place, files] of index.files.entries()) {
    const [disk, memory, state] = files.blobs;
    const before = index.files[place - 1];

    if (disk?.digest === digest) {
      return {
        kind: 'disk',
        id: toTagged<FilesID>(files.id),
        base: before === undefined ? null : toTagged<FilesID>(before.id),
      };
    }

    if (memory?.digest === digest) {
      return { kind: 'memory' };
    }

    if (state?.digest === digest) {
      return { kind: 'state' };
    }
  }

  return index.systemDrive?.digest === digest ? { kind: 'systemDrive' } : null;
}

async function* dropBytes(
  body: AsyncIterable<Uint8Array>,
  count: number,
): AsyncGenerator<Uint8Array, void, undefined> {
  let left = count;

  for await (const chunk of body) {
    const kept = chunk.subarray(Math.min(left, chunk.byteLength));

    left -= chunk.byteLength - kept.byteLength;

    if (kept.byteLength > 0) {
      yield kept;
    }
  }
}
