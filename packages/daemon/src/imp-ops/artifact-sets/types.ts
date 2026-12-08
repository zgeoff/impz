import type { Artifact, ArtifactHolder } from '../../vm/storage/artifacts/types';

export interface OciIndex {
  readonly schemaVersion: 2;
  readonly mediaType: 'application/vnd.oci.image.index.v1+json';
  readonly manifests: readonly {
    readonly mediaType: string;
    readonly digest: string;
    readonly size: number;
    readonly artifactType: string;

    // `dev.impz.artifact.id`, `dev.impz.artifact.kind`, and `dev.impz.artifact.tags`, a JSON
    // list of `{ scope, name }`
    readonly annotations: Readonly<Record<string, string>>;
  }[];
  readonly annotations: Readonly<Record<string, string>>;
}

// A blob as the repository stores it. A registry keeps a manifest apart from the other blobs,
// so each call names the media type.
export interface BlobDescriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly sizeBytes: number;
}

export type ArtifactRepositoryKind = 'peer' | 'registry';

// Each call takes the signal of the operation that makes it, so an abort ends the call, and the
// process that serves it, in place of waiting on a repository that has stalled.
export interface ArtifactRepository {
  readonly kind: ArtifactRepositoryKind;
  readonly hasBlob: (blob: BlobDescriptor, signal: AbortSignal) => Promise<boolean>;
  readonly putBlob: (
    blob: BlobDescriptor,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly openBlob: (
    blob: BlobDescriptor,
    signal: AbortSignal,
  ) => Promise<ReadableStream<Uint8Array>>;

  // written last: its presence is the commit
  readonly putIndex: (name: string, index: OciIndex, signal: AbortSignal) => Promise<void>;
  readonly readIndex: (name: string, signal: AbortSignal) => Promise<OciIndex | undefined>;
}

interface PublishRequest {
  // the index's tag, such as `move/<ticketId>`
  readonly name: string;

  // the repository that impd's setting configures
  readonly repository: ArtifactRepositoryKind;

  // parents are added
  readonly artifactIds: readonly string[];

  // Held on every artifact that the set names, parents included, from before the first upload until
  // the caller drops it with `ArtifactService`: a set stays while its receiver fetches it. The
  // publish never drops it, even when it fails, so the caller drops it at the end of the set's life.
  readonly holder: ArtifactHolder;
  readonly annotations: Readonly<Record<string, string>>;
}

// the index's tag and digest, and the artifacts it names
interface SetDescriptor {
  readonly name: string;
  readonly digest: string;
  readonly artifacts: readonly { readonly id: string; readonly digest: string }[];
}

interface FetchRequest {
  readonly name: string;

  // the repository that impd's setting configures
  readonly repository: ArtifactRepositoryKind;

  // A fetched artifact needs a holder or a tag, or retention takes it.
  readonly holder: ArtifactHolder;

  // `keep` writes the index's tags, and a tag that names another artifact here refuses the fetch
  readonly tags: 'keep' | 'drop';
}

export interface ArtifactSets {
  readonly publishSet: (request: PublishRequest) => Promise<SetDescriptor>;
  readonly fetchSet: (request: FetchRequest) => Promise<Artifact[]>;
}

export type ArtifactSetErrorCode =
  | 'SET_MISSING'
  | 'SET_INVALID'
  | 'BLOB_CORRUPT'
  | 'BLOB_MISSING'
  | 'PARENT_MISSING'
  | 'ID_DIGEST_MISMATCH'
  | 'ARTIFACT_CHANGED'
  | 'HOLD_REFUSED'
  | 'REPOSITORY_MISSING';
