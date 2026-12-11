import { match } from 'ts-pattern';
import type { ArtifactKind, DeltaPart, PartName } from '../../vm/storage/artifacts/types';

// The most layers a checkpoint history carries, which keeps its manifest under its 1 MiB cap
export const MAX_HISTORY_LAYERS = 4096;

// The parts that an artifact of a kind has: a disk for the kinds that hold one, the VM's state and
// memory for the kinds that hold a snapshot, and for a checkpoint history `delta-0` up to the last
// of the layers it names, in order, or null when it names no layer or too many.
export function toKindParts(kind: ArtifactKind, layerCount: number): readonly PartName[] | null {
  return match(kind)
    .with('sleep', 'boot-template', () => ['vmstate', 'mem'] as const)
    .with('checkpoint-history', () =>
      layerCount < 1 || layerCount > MAX_HISTORY_LAYERS
        ? null
        : Array.from({ length: layerCount }, (_, index): DeltaPart => `delta-${index}`),
    )
    .with('image', 'template', 'checkpoint', 'move-disk', 'system-drive', () => ['disk'] as const)
    .exhaustive();
}
