import type { SpawnProcess } from '../../platform/process/types';
import type { PART_NAMES } from './constants';

// the layer of a checkpoint history that holds the blocks its checkpoint changed
export type DeltaPart = `delta-${number}`;

export type PartName = (typeof PART_NAMES)[number] | DeltaPart;

// the parts that are a file in the artifact's folder
export type FilePart = Exclude<PartName, 'zfs-stream'>;

// the kinds of artifact whose files a caller writes into a staged folder
export type StagedArtifactKind = 'sleep' | 'boot-template' | 'checkpoint-history';

// A key that a migrated artifact carries names files where today's layout keeps them: an image's
// digest, `<impId>/<checkpointId>`, `<impId>/sleep`, or `templates/<key>`. A staging key is
// `<impId>/new-<operationId>` or `templates/new-<buildId>`. A new key is its ID.
export type ParsedStorageKey =
  | { readonly kind: 'artifact'; readonly key: string }
  | { readonly kind: 'legacy-image'; readonly digest: string }
  | {
      readonly kind: 'legacy-checkpoint';
      readonly impId: string;
      readonly checkpointId: string;
    }

  // the files of an imp's sleep memory, where its snapshot folder keeps them
  | { readonly kind: 'legacy-sleep'; readonly impId: string }

  // The folder in an imp's snapshot folder that a sleep's snapshot is written into, where the imp's
  // jail can reach it, until the sleep commits it as an artifact.
  | { readonly kind: 'sleep-stage'; readonly impId: string; readonly operationId: string }

  // the folder of a boot template that an older impd built, in the templates folder
  | { readonly kind: 'legacy-template'; readonly key: string }

  // The folder in the templates folder that a template build's snapshot is written into, where the
  // build's jail can reach it, until the build commits it as an artifact.
  | { readonly kind: 'template-stage'; readonly buildId: string };

// one record of a disk delta, at its offset in the disk
export interface DeltaRecord {
  readonly offset: number;
  readonly length: number;
  readonly kind: 'data' | 'zero';
}

interface UnsquashfsSpawnOptions {
  readonly stdout: 'pipe';
  readonly stderr: 'ignore';
  readonly env: Record<string, string | undefined>;
}

// what reading the agent's header needs of unsquashfs: its output, and a way to stop it
interface UnsquashfsProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly kill: () => void;
}

// Bun's spawn, or a stand-in that returns only what the header read needs
/* @internal */
export type SpawnUnsquashfsStandIn = (
  argv: string[],
  options: UnsquashfsSpawnOptions,
) => UnsquashfsProcess;

export type SpawnUnsquashfs = SpawnProcess | SpawnUnsquashfsStandIn;
