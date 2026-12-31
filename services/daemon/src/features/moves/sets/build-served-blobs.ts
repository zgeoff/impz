import invariant from 'tiny-invariant';
import type { ArtifactRow } from '../../../platform/db/artifact-row';
import { buildArtifactDocuments } from '../../../vm/storage/artifacts/build-artifact-documents';
import { parsePartDigests } from '../../../vm/storage/artifacts/parse-part-digests';
import { toArtifact } from '../../../vm/storage/artifacts/to-artifact';
import { toPartMediaType } from '../../../vm/storage/artifacts/to-part-media-type';
import type { FilePart } from '../../../vm/storage/artifacts/types';

export interface ServedBlob {
  readonly digest: string;
  readonly mediaType: string;
  readonly sizeBytes: number;

  // a document is rebuilt from the row, a file part is a file of the artifact's storage, and a
  // `zfs-stream` part is a `zfs send` of the artifact's `@base`, run again for each read
  readonly origin:
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'part'; readonly storageKey: string; readonly part: FilePart }
    | { readonly kind: 'stream'; readonly storageKey: string };
}

// The blobs that an artifact serves: its manifest, its config and each part, named by the digests
// that the row stores. Hashes nothing. Null for an artifact that is not sealed or has no stored part
// digests.
export function buildServedBlobs(
  row: Readonly<ArtifactRow>,
  parentDigest: string | null,
): ServedBlob[] | null {
  if (row.digest === null || row.state !== 'ready') {
    return null;
  }

  const artifact = toArtifact(row);
  const stored = parsePartDigests(row.part_digests, artifact.parts);

  if (stored === null) {
    return null;
  }

  const parts = artifact.parts.map((part) => {
    const each = stored.parts[part];

    invariant(each !== undefined, `the part digests lack part ${part}`);

    return { part, digest: each.digest, sizeBytes: each.sizeBytes };
  });

  const built = buildArtifactDocuments(
    {
      kind: artifact.kind,
      parts: parts.map((entry) => ({
        part: entry.part,
        sizeBytes: entry.sizeBytes,
        sha256: entry.digest.slice('sha256:'.length),
      })),
      parentDigest,
      meta: artifact.meta,
    },
    () => stored.configDigest,
  );

  const documents: ServedBlob[] = [
    {
      digest: row.digest,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      sizeBytes: Buffer.byteLength(built.manifest),
      origin: { kind: 'text', text: built.manifest },
    },
    {
      digest: stored.configDigest,
      mediaType: 'application/vnd.impz.artifact.config.v1+json',
      sizeBytes: Buffer.byteLength(built.config),
      origin: { kind: 'text', text: built.config },
    },
  ];

  const files = parts.map((entry): ServedBlob => ({
    digest: entry.digest,
    mediaType: toPartMediaType(entry.part),
    sizeBytes: entry.sizeBytes,
    origin:
      entry.part === 'zfs-stream'
        ? { kind: 'stream', storageKey: artifact.storageKey }
        : { kind: 'part', storageKey: artifact.storageKey, part: entry.part },
  }));

  return [...documents, ...files];
}
