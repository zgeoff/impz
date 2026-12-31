import { buildArtifactManifest } from '../../../core/files/artifacts/build-artifact-manifest';
import { buildPartDigests } from '../../../core/files/artifacts/build-part-digests';
import { parsePartDigests } from '../../../core/files/artifacts/parse-part-digests';
import { toArtifact } from '../../../core/files/artifacts/to-artifact';
import type { ArtifactRow } from '../../../platform/db/artifact-row';

// A sealed move-disk as a move between two ZFS hosts publishes it, with the `zfs send` stream of
// its `@base` as its one part, whose digest the capture recorded beside the disk's. Null for a row
// with no recorded stream.
export function toStreamForm(row: Readonly<ArtifactRow>): ArtifactRow | null {
  if (row.kind !== 'move-disk' || row.parent_id !== null || row.digest === null) {
    return null;
  }

  const stored = parsePartDigests(row.part_digests, ['zfs-stream']);
  const stream = stored?.parts['zfs-stream'];

  if (stream === undefined) {
    return null;
  }

  const hash = { sha256: stream.digest.slice('sha256:'.length), sizeBytes: stream.sizeBytes };

  const built = buildArtifactManifest({
    kind: 'move-disk',
    parts: [{ part: 'zfs-stream', ...hash }],
    parentDigest: null,
    meta: toArtifact(row).meta,
  });

  return {
    ...row,
    digest: built.digest,
    parts: JSON.stringify(['zfs-stream']),
    part_digests: buildPartDigests(['zfs-stream'], [hash], built.configDigest),
  };
}
