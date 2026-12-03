import type { JsonValue } from '@impz/durable';
import type * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ArtifactCreateParamsSchema } from './artifact-create-params-schema';

export type ArtifactKind = 'image' | 'template' | 'checkpoint' | 'sleep' | 'boot-template';

export type PartName = 'disk' | 'config' | 'vmstate' | 'mem';

export type ArtifactHolder =
  | `imp:${string}`
  | `artifact:${string}`
  | `pin:${string}`
  | `operation:${string}`;

export interface Tag {
  readonly scope: 'images' | 'boot' | { readonly imp: string };

  // 'sleep' is reserved: only a sleep artifact can take it
  readonly name: string;
}

export interface StoredTag {
  readonly scope: string;
  readonly name: string;
}

export type Hold = { readonly holder: ArtifactHolder } | { readonly tag: Tag };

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

export type TagWrite =
  | { readonly kind: 'insert' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'move' }
  | { readonly kind: 'refuse'; readonly refusal: ArtifactRefusal };

type ArtifactSource =
  | { readonly kind: 'imp-disk'; readonly impId: string }
  | { readonly kind: 'tar'; readonly path: string };

export interface CreateArtifactRequest {
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId?: string;
  readonly source: ArtifactSource;
  readonly meta?: JsonValue;

  readonly tag?: Tag;
  readonly holder?: ArtifactHolder;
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
  readonly holdArtifact: (
    id: string,
    by: Hold,
    trx?: ImpTransaction,
  ) => Promise<HoldArtifactResult>;
  readonly releaseArtifact: (id: string, by: Hold, trx?: ImpTransaction) => Promise<void>;
  readonly readTagged: (tag: Tag, trx?: ImpTransaction) => Promise<Artifact | undefined>;

  // Starts any seal not yet run, a migrated artifact's included. Resolves with the artifacts in
  // the order given, once each has a digest. Rejects when an artifact is gone or removing, when a
  // seal has failed 3 times, and when the signal aborts.
  readonly waitForSeals: (ids: readonly string[], signal: AbortSignal) => Promise<Artifact[]>;
}
