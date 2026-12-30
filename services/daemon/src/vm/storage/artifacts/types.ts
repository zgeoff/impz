import type { ArtifactFiles } from '@impz/api';
import type { JsonValue } from '@impz/durable';
import type * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ArtifactCreateParamsSchema } from './artifact-create-params-schema';
import type { PART_NAMES } from './constants';

// `move-disk` is the disk of a stopped imp that a move sends. It has a kind of its own, so no list
// of an imp's checkpoints shows it. `system-drive` is the system drive that a warm move sends to a
// host that lacks it, as one `disk` part.
export type ArtifactKind =
  | 'image'
  | 'template'
  | 'checkpoint'
  | 'sleep'
  | 'boot-template'
  | 'move-disk'
  | 'system-drive'

  // every checkpoint that a move over a set carries, one `delta-<i>` part each, oldest first
  | 'checkpoint-history'
  | 'backup'
  | 'watchdog';

// the layer of a checkpoint history that holds the blocks its checkpoint changed
export type DeltaPart = `delta-${number}`;

export type PartName = (typeof PART_NAMES)[number] | DeltaPart;

// the parts that are a file in the artifact's folder
export type FilePart = Exclude<PartName, 'zfs-stream'>;

export type ArtifactHolder =
  | `imp:${string}`
  | `artifact:${string}`
  | `pin:${string}`
  | `operation:${string}`

  // a set in flight, such as `set:move/<ticketId>`, that its caller drops when the set is done with
  | `set:${string}`;

export interface Tag {
  readonly scope: 'images' | 'boot' | { readonly imp: string };

  // 'sleep' is reserved: only a sleep artifact can take it
  readonly name: string;
}

export interface StoredTag {
  readonly scope: string;
  readonly name: string;
}

export type Hold =
  | { readonly holder: ArtifactHolder }

  // `detail` is an image name's ref and the time it was first written
  | { readonly tag: Tag; readonly detail?: TagDetail };

export interface Artifact {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId: string | null;
  readonly storageKey: string;
  readonly digest: string | null;
  readonly sealError: string | null;
  readonly sourceDigest: string | null;
  readonly state: 'ready' | 'removing';
  readonly parts: readonly PartName[];
  readonly meta: JsonValue | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
}

export interface PartHash {
  readonly sizeBytes: number;
  readonly sha256: string;
}

export type ArtifactCreateParams = z.infer<typeof ArtifactCreateParamsSchema>;

export type ArtifactRefusal =
  | { readonly code: 'ARTIFACT_MISSING'; readonly artifactId: string }
  | { readonly code: 'ARTIFACT_REMOVING'; readonly artifactId: string }
  | {
      readonly code: 'ARTIFACT_TAG_TAKEN';
      readonly tag: StoredTag;
      readonly artifactId: string;
    }
  | { readonly code: 'ARTIFACT_TAG_RESERVED'; readonly tag: StoredTag }
  | { readonly code: 'ARTIFACT_HOLDER_INVALID'; readonly holder: string };

export interface TagDetail {
  readonly ref: string | null;
  readonly atMs: number;
}

export type TagWrite =
  | { readonly kind: 'insert' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'move' }
  | { readonly kind: 'refuse'; readonly refusal: ArtifactRefusal };

type ArtifactSource =
  | { readonly kind: 'imp-disk'; readonly impId: string }
  | { readonly kind: 'tar'; readonly path: string; readonly config?: JsonValue }

  // finished files, such as an image that a move or a restore brings
  | { readonly kind: 'files'; readonly parts: { readonly disk: string } };

export interface CreateArtifactRequest {
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId?: string;
  readonly source: ArtifactSource;
  readonly meta?: JsonValue;

  // a registry's digest or a build hash; never the identity
  readonly sourceDigest?: string;

  // kept as the artifact's `config.json`, beside its parts
  readonly configPath?: string;

  // the creation time, when a replay writes an artifact that already had one
  readonly createdAtMs?: number;

  readonly tag?: Tag;

  // an image's name tag takes this ref
  readonly tagRef?: string;
  readonly holder?: ArtifactHolder;
}

// The files of an artifact that its caller wrote into a staged folder
export interface CommitStagedRequest {
  readonly kind: 'sleep' | 'boot-template' | 'checkpoint-history';
  readonly origin: { readonly impId: string } | null;

  // the durable operation that wrote the folder: a second commit under it finds the first
  readonly operationId: string;

  // the ID after the kind's prefix, the operation's ID unless the operation commits a second
  // artifact of the kind
  readonly name?: string;
  readonly stageKey: string;
  readonly parts: readonly FilePart[];
  readonly meta: JsonValue;
  readonly tag?: Tag;
  readonly holder?: ArtifactHolder;

  // holds that go in the same transaction
  readonly releases?: readonly { readonly artifactId: string; readonly holder: ArtifactHolder }[];

  // holds of one holder on every artifact of a kind, which go in the same transaction
  readonly releaseKinds?: readonly {
    readonly kind: ArtifactKind;
    readonly holder: ArtifactHolder;
  }[];
}

export type CreateArtifactResult =
  | { readonly kind: 'created'; readonly artifact: Artifact }
  | { readonly kind: 'refused'; readonly refusal: ArtifactRefusal };

export type HoldArtifactResult =
  | { readonly kind: 'held' }
  | { readonly kind: 'refused'; readonly refusal: ArtifactRefusal };

export interface ArtifactService {
  // Returns once the row is committed. The commit is the operation's own transaction, so a caller
  // cannot pass one: the database has one connection, and an open transaction would hold it
  // while the operation waits for it.
  readonly createArtifact: (request: CreateArtifactRequest) => Promise<CreateArtifactResult>;

  // Makes the folder that the caller wrote an artifact, with no copy, and writes its row, its tag
  // and its holders in one transaction of its own. A rerun under the same operation returns the
  // artifact that the first run made.
  readonly commitStaged: (request: CommitStagedRequest) => Promise<Artifact>;
  readonly holdArtifact: (
    id: string,
    by: Hold,
    trx?: ImpTransaction,
  ) => Promise<HoldArtifactResult>;
  readonly releaseArtifact: (id: string, by: Hold, trx?: ImpTransaction) => Promise<void>;

  // Stats the disk file of each ready artifact and lists those whose file is missing or
  // unreadable. It changes no row and no file.
  readonly checkFiles: () => Promise<ArtifactFiles>;
  readonly readTagged: (tag: Tag, trx?: ImpTransaction) => Promise<Artifact | undefined>;

  // Starts any seal not yet run, a migrated artifact's included. Resolves with the artifacts in
  // the order given, once each has a digest. Rejects when an artifact is gone or removing, when a
  // seal has failed 3 times, and when the signal aborts.
  readonly waitForSeals: (ids: readonly string[], signal: AbortSignal) => Promise<Artifact[]>;
}

interface ArtifactManifestPart {
  readonly part: PartName;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ArtifactManifestInput {
  readonly kind: ArtifactKind;
  readonly parts: readonly ArtifactManifestPart[];
  readonly parentDigest: string | null;
  readonly meta: JsonValue | null;
}
