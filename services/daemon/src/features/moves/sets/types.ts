import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { Artifact, ArtifactHolder } from '../../../vm/storage/artifacts/types';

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

// What a fetch reads from. A peer is another host, named by the URL it listens on, the issuer that
// must sign its answers, and the ID of the ticket of the send that holds the set. The secret of the
// ticket is read from this host's own record at each dial, and never stored with the fetch.
export type FetchRepository =
  | { readonly kind: 'registry' }
  | {
      readonly kind: 'peer';
      readonly url: string;
      readonly issuer: string;
      readonly ticketId: string;
    };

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

  // Written last: its presence is the commit. The holder is the set's, which a `peer` store keeps
  // with the index so releasing the set drops both; a registry ignores it.
  readonly putIndex: (
    name: string,
    index: OciIndex,
    signal: AbortSignal,
    holder: ArtifactHolder,
  ) => Promise<void>;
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
  // the caller drops it: a set stays while its receiver fetches it. The publish never drops it, even
  // when it fails, so the caller drops it at the end of the set's life.
  readonly holder: ArtifactHolder;
  readonly annotations: Readonly<Record<string, string>>;

  // The move-disk artifacts that the set carries as their `zfs-stream` part, whose digest the
  // capture recorded, in place of their disk. Only a ZFS host publishes one.
  readonly streamIds?: readonly string[];
}

// the index's tag and digest, and the artifacts it names
interface SetDescriptor {
  readonly name: string;
  readonly digest: string;
  readonly artifacts: readonly { readonly id: string; readonly digest: string }[];
}

interface FetchRequest {
  readonly name: string;

  // A registry is the one that impd's setting configures. A peer is named here, since a move names
  // its sender.
  readonly repository: FetchRepository;

  // A fetched artifact needs a holder or a tag, or retention takes it.
  readonly holder: ArtifactHolder;

  // `keep` writes the index's tags, and a tag that names another artifact here refuses the fetch
  readonly tags: 'keep' | 'drop';

  // Refuses the set before it stages a byte when its layers declare more than this, plus the
  // allowance of one document per manifest, or when it names too many manifests.
  readonly maxBytes?: number;

  // The most room the fetch holds while it stages its files, which is otherwise the lengths its
  // fresh layers declare: a sparse disk declares its length, and its staged file takes its data.
  // The data the fetch writes stays within it: the write that would pass it refuses the fetch.
  readonly roomBytes?: number;

  // The caller holds `roomBytes` for the fetch, so the fetch holds none of its own while this
  // process runs it. A fetch that a restart reruns holds its own.
  readonly isRoomHeld?: boolean;

  // Takes the set's move-disk as a `zfs send` stream, received into a dataset under this quota,
  // whose disk image has this length. A fetch without it refuses a set that carries a stream.
  readonly stream?: { readonly quotaBytes: number; readonly diskBytes: number };

  // The checkpoint history the set must carry: its layer count, and the most bytes its layers
  // declare. A fetch without it refuses a set that carries a history.
  readonly history?: { readonly layers: number; readonly maxBytes: number };

  // The digest of the index the caller read and checked, taken over the parsed index written as JSON
  // again, never over the bytes it came in: the fetch refuses any other index before it reads a
  // manifest.
  readonly indexDigest?: string;
}

// The artifacts a fetch holds, and the annotations of the index that named them
interface FetchedSet {
  readonly artifacts: Artifact[];
  readonly annotations: Readonly<Record<string, string>>;
}

export interface ArtifactSets {
  readonly publishSet: (request: PublishRequest) => Promise<SetDescriptor>;
  readonly fetchSet: (request: FetchRequest) => Promise<FetchedSet>;

  // Drops the index that a publish to `peer` stored under this name, and every row of its holder,
  // in one transaction. Nothing happens for a name with no index.
  readonly releaseSet: (name: string, trx?: ImpTransaction) => Promise<void>;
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
