import invariant from 'tiny-invariant';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import { buildArtifactManifest } from '../../vm/storage/artifacts/build-artifact-manifest';
import { parsePartDigests } from '../../vm/storage/artifacts/parse-part-digests';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { PartName } from '../../vm/storage/artifacts/types';
import { toPartMediaType } from './to-part-media-type';

export interface ServedBlob {
  readonly digest: string;
  readonly mediaType: string;
  readonly sizeBytes: number;

  // a document is rebuilt from the row, and a part is a file of the artifact's storage
  readonly origin:
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'part'; readonly storageKey: string; readonly part: PartName };
}

// The blobs that an artifact serves: its manifest, its config and each part, named by the digests
// that the row stores. Hashes nothing. Null for an artifact that is not sealed, has no stored part
// digests, or whose stored digests no longer build its manifest's digest.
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
    const each = stored[part];

    invariant(each !== undefined, `the part digests lack part ${part}`);

    return { part, digest: each.digest, sizeBytes: each.sizeBytes };
  });

  const built = buildArtifactManifest({
    kind: artifact.kind,
    parts: parts.map((entry) => ({
      part: entry.part,
      sizeBytes: entry.sizeBytes,
      sha256: entry.digest.slice('sha256:'.length),
    })),
    parentDigest,
    meta: artifact.meta,
  });

  if (built.digest !== row.digest) {
    return null;
  }

  const documents: ServedBlob[] = [
    {
      digest: built.digest,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      sizeBytes: Buffer.byteLength(built.manifest),
      origin: { kind: 'text', text: built.manifest },
    },
    {
      digest: built.configDigest,
      mediaType: 'application/vnd.impz.artifact.config.v1+json',
      sizeBytes: Buffer.byteLength(built.config),
      origin: { kind: 'text', text: built.config },
    },
  ];

  const files = parts.map((entry): ServedBlob => ({
    digest: entry.digest,
    mediaType: toPartMediaType(entry.part),
    sizeBytes: entry.sizeBytes,
    origin: { kind: 'part', storageKey: artifact.storageKey, part: entry.part },
  }));

  return [...documents, ...files];
}
