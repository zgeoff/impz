import type { ArtifactKind, PartName } from '../../vm/storage/artifacts/types';

// The parts that every artifact of a kind has: a disk for the kinds that hold one, and the VM's
// state and memory for the kinds that hold a snapshot.
export function toKindParts(kind: ArtifactKind): readonly PartName[] {
  return kind === 'sleep' || kind === 'boot-template' ? ['vmstate', 'mem'] : ['disk'];
}
