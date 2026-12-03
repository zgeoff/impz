import { expect, test } from 'bun:test';
import { buildArtifactManifest } from './build-artifact-manifest';

// The disk's sha256 is that of the bytes `abc`, and the manifest and its digests come from
// sha256sum over the canonical text, so the test does not reuse the code it checks.
test('#buildArtifactManifest writes the manifest of a checkpoint with a parent and meta', () => {
  const result = buildArtifactManifest({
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
  });

  expect(result).toStrictEqual({
    config:
      '{"kind":"checkpoint","meta":{"count":1,"label":"before"},"parentDigest":"sha256:aaaa","parts":["disk"]}',
    configDigest: 'sha256:f2e69601253d89deeeca81c330c0bed2a2b1a7db518521a2fdbdffbb5cd11355',
    manifest:
      '{"artifactType":"application/vnd.impz.checkpoint.v1","config":{"digest":"sha256:f2e69601253d89deeeca81c330c0bed2a2b1a7db518521a2fdbdffbb5cd11355","mediaType":"application/vnd.impz.artifact.config.v1+json","size":103},"layers":[{"digest":"sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","mediaType":"application/vnd.impz.part.disk.v1","size":3}],"mediaType":"application/vnd.oci.image.manifest.v1+json","schemaVersion":2}',
    digest: 'sha256:66c4d81ad447796108e2256df496ba568a5bb00cca131656a6d6ecda168adfe9',
  });
});

test('#buildArtifactManifest gives one digest to one input whatever its key order', () => {
  const parts = [{ part: 'disk', sizeBytes: 3, sha256: 'ab'.repeat(32) }] as const;

  const first = buildArtifactManifest({
    kind: 'image',
    parts,
    parentDigest: null,
    meta: { first: 1, second: { inner: 2, other: 3 } },
  });

  const second = buildArtifactManifest({
    kind: 'image',
    parts,
    parentDigest: null,
    meta: { second: { other: 3, inner: 2 }, first: 1 },
  });

  expect(second).toStrictEqual(first);
});

test('#buildArtifactManifest gives another digest to a changed part', () => {
  const first = buildArtifactManifest({
    kind: 'image',
    parts: [{ part: 'disk', sizeBytes: 3, sha256: 'ab'.repeat(32) }],
    parentDigest: null,
    meta: null,
  });

  const second = buildArtifactManifest({
    kind: 'image',
    parts: [{ part: 'disk', sizeBytes: 3, sha256: 'cd'.repeat(32) }],
    parentDigest: null,
    meta: null,
  });

  expect(second.digest).not.toBe(first.digest);
});

// The expected digest comes from sha256sum over the manifest text, with the config's metadata keys
// in UTF-16 order: "10" before "2".
test('#buildArtifactManifest sorts integer-like metadata keys as text', () => {
  const result = buildArtifactManifest({
    kind: 'image',
    parts: [{ part: 'disk', sizeBytes: 3, sha256: 'ab'.repeat(32) }],
    parentDigest: null,
    meta: { '2': 'b', '10': 'a' },
  });

  expect(result.digest).toBe(
    'sha256:69545ab7b2ea20083aa948a306e17ac590beefa858ce2906e8603cd94db3bfd3',
  );
});
