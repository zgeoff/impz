import type { Artifact, ArtifactHolder } from '../../vm/storage/artifacts/types';

export interface OciDescriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
}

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

export interface ArtifactRepository {
  readonly kind: 'peer' | 'registry';
  readonly hasBlob: (blob: BlobDescriptor) => Promise<boolean>;
  readonly putBlob: (blob: BlobDescriptor, body: ReadableStream<Uint8Array>) => Promise<void>;
  readonly openBlob: (blob: BlobDescriptor) => Promise<ReadableStream<Uint8Array>>;

  // written last: its presence is the commit
  readonly putIndex: (name: string, index: OciIndex) => Promise<void>;
  readonly readIndex: (name: string) => Promise<OciIndex | undefined>;
}

export interface PublishRequest {
  // the index's tag, such as `move/<ticketId>`
  readonly name: string;
  readonly repository: ArtifactRepository;

  // parents are added
  readonly artifactIds: readonly string[];
  readonly annotations: Readonly<Record<string, string>>;
}

// the index's tag and digest, and the artifacts it names
export interface SetDescriptor {
  readonly name: string;
  readonly digest: string;
  readonly artifacts: readonly { readonly id: string; readonly digest: string }[];
}

export interface FetchRequest {
  readonly name: string;
  readonly repository: ArtifactRepository;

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
  | 'PART_UNSUPPORTED'
  | 'REPOSITORY_MISSING';
