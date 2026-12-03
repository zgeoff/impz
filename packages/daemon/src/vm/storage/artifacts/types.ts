import type { JsonValue } from '@impz/durable';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';

export type ArtifactKind = 'image' | 'template' | 'checkpoint' | 'sleep' | 'boot-template';

type PartName = 'disk' | 'config' | 'vmstate' | 'mem';

type ArtifactHolder =
  | `imp:${string}`
  | `artifact:${string}`
  | `pin:${string}`
  | `operation:${string}`;

export interface Tag {
  readonly scope: 'images' | 'boot' | { readonly imp: string };

  // 'sleep' is reserved: a checkpoint label can't take it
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

type ArtifactSource =
  | { readonly kind: 'imp-disk'; readonly impId: string }
  | { readonly kind: 'tar'; readonly path: string };

export interface CreateArtifactRequest {
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId?: string;
  readonly source: ArtifactSource;
  readonly meta?: JsonValue;

  // fails when the tag names another artifact, except a moving tag
  readonly tag?: Tag;
  readonly holder?: ArtifactHolder;
}

export interface ArtifactService {
  // returns once the row is committed; the commit is the operation's own transaction, so it takes
  // no caller's
  readonly createArtifact: (request: CreateArtifactRequest) => Promise<Artifact>;
  readonly holdArtifact: (id: string, by: Hold, trx?: ImpTransaction) => Promise<void>;
  readonly releaseArtifact: (id: string, by: Hold, trx?: ImpTransaction) => Promise<void>;
  readonly readTagged: (tag: Tag, trx?: ImpTransaction) => Promise<Artifact | undefined>;
}
