import type { Checkpoint, CheckpointDetail, KeptCheckpoint } from '@impz/api';
import { IMP_HOLDERS, IMP_HOLDER_PREFIX, PIN_HOLDER_PREFIX } from './constants';
import type { CheckpointStore } from './types';

export interface CheckpointRecord {
  readonly id: string;
  readonly identity?: Readonly<{ origin: string; wasPending: boolean }> | undefined;
  readonly impId: string;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly sizeBytes: number | null;
  readonly diskBytes: number;

  // the name the artifact's files go by on the backend
  readonly storageKey: string;
}

// The hold makes the checkpoint: its files can outlive it, because a pin or a fork holds them too.
// Files that several imps hold are a checkpoint of each. This reads one of them, so call it for
// files that one imp holds, such as those that a capture just made.
export async function readCheckpointById(
  store: Pick<CheckpointStore, 'listHeld'>,
  id: string,
): Promise<CheckpointRecord | undefined> {
  const [checkpoint] = await store.listHeld(IMP_HOLDERS, { id });

  return checkpoint;
}

// newest first
export function listCheckpoints(
  store: Pick<CheckpointStore, 'listHeld'>,
  impID: string,
): Promise<CheckpointRecord[]> {
  return store.listHeld(IMP_HOLDERS, { impID });
}

export async function readCheckpoint(
  store: Pick<CheckpointStore, 'listHeld'>,
  impID: string,
  ref: string,
): Promise<CheckpointRecord | undefined> {
  const listed = await listCheckpoints(store, impID);

  return (
    listed.find((checkpoint) => checkpoint.id === ref) ??
    listed.find((checkpoint) => checkpoint.label === ref)
  );
}

export interface CheckpointDetailRecord {
  readonly checkpoint: CheckpointRecord;
  readonly isPinned: boolean;

  // the sealed manifest's digest, null while the checkpoint seals
  readonly digest: string | null;
}

export async function readCheckpointDetails(
  store: Pick<CheckpointStore, 'readDigests'>,
  checkpoints: readonly CheckpointRecord[],
  pinnedIDs: ReadonlySet<string>,
): Promise<CheckpointDetailRecord[]> {
  const digests = await store.readDigests(checkpoints.map((checkpoint) => checkpoint.id));

  return checkpoints.map((checkpoint) => ({
    checkpoint,
    isPinned: pinnedIDs.has(checkpoint.id),
    digest: digests.get(checkpoint.id) ?? null,
  }));
}

// Those of the pinned checkpoints that no imp holds any longer: their imp was removed, or let the
// checkpoint go.
export async function listKeptCheckpoints(
  store: Pick<CheckpointStore, 'listUnheld'>,
  pinnedIDs: readonly string[],
): Promise<CheckpointDetailRecord[]> {
  const kept = await store.listUnheld(IMP_HOLDERS, pinnedIDs);

  return kept.map((files) => ({
    checkpoint: files.checkpoint,
    isPinned: true,
    digest: files.digest,
  }));
}

// every checkpoint of the host that an imp or a pin keeps
export function listCheckpointFiles(store: Pick<CheckpointStore, 'listFiles'>) {
  return store.listFiles(IMP_HOLDER_PREFIX);
}

// the imps that hold checkpoints and have no row any more
export async function listGoneImpIDs(
  store: Pick<CheckpointStore, 'listHolders' | 'listImpIDs'>,
): Promise<string[]> {
  const holders = await store.listHolders(IMP_HOLDER_PREFIX);
  const listed = await store.listImpIDs();

  const impIDs = new Set(listed);

  return holders
    .filter((holder) => !holder.startsWith(PIN_HOLDER_PREFIX))
    .map((holder) => holder.slice(IMP_HOLDER_PREFIX.length))
    .filter((id) => !impIDs.has(id));
}

export type ToAPICheckpoint = (checkpoint: CheckpointRecord) => Checkpoint;

export function toApiCheckpointDetail(
  detail: Readonly<CheckpointDetailRecord>,
  toCheckpoint: ToAPICheckpoint,
): CheckpointDetail {
  return {
    ...toCheckpoint(detail.checkpoint),
    pinned: detail.isPinned,
    digest: detail.digest,
  };
}

export function toApiKeptCheckpoint(
  detail: Readonly<CheckpointDetailRecord>,
  toCheckpoint: ToAPICheckpoint,
): KeptCheckpoint {
  return {
    ...toApiCheckpointDetail(detail, toCheckpoint),
    originImpID: detail.checkpoint.impId,
  };
}
