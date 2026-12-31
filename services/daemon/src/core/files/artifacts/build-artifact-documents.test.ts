import { expect, test } from 'bun:test';
import { buildArtifactDocuments } from './build-artifact-documents';

test('#buildArtifactDocuments writes the config and manifest of a checkpoint with the config digest it is given', () => {
  const result = buildArtifactDocuments(
    {
      kind: 'checkpoint',
      parts: [
        {
          part: 'disk',
          sizeBytes: 3,
          sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        },
      ],
      parentDigest: 'sha256:aaaa',
      meta: { label: 'before', count: 1 },
    },
    () => 'sha256:f2e69601253d89deeeca81c330c0bed2a2b1a7db518521a2fdbdffbb5cd11355',
  );

  expect(result).toStrictEqual({
    configDigest: 'sha256:f2e69601253d89deeeca81c330c0bed2a2b1a7db518521a2fdbdffbb5cd11355',
    config:
      '{"kind":"checkpoint","meta":{"count":1,"label":"before"},"parentDigest":"sha256:aaaa","parts":["disk"]}',
    manifest:
      '{"artifactType":"application/vnd.impz.checkpoint.v1","config":{"digest":"sha256:f2e69601253d89deeeca81c330c0bed2a2b1a7db518521a2fdbdffbb5cd11355","mediaType":"application/vnd.impz.artifact.config.v1+json","size":103},"layers":[{"digest":"sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","mediaType":"application/vnd.impz.part.disk.v1","size":3}],"mediaType":"application/vnd.oci.image.manifest.v1+json","schemaVersion":2}',
  });
});
