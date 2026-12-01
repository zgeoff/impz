import { expect, test } from 'bun:test';
import { BackupManifestSchema } from './backup-manifest';

test('it reads an image of a manifest from before guest architectures as x86_64', () => {
  const stored = `{"version":1,"runId":"run","createdAt":"2026-10-01T00:00:00Z","imps":[],
    "images":[{"name":"ubuntu","ref":"ubuntu:latest","digest":"sha256:ubuntu","sizeBytes":6,
    "dir":"images/ubuntu"}]}`;

  const manifest = BackupManifestSchema.parse(JSON.parse(stored));

  expect(manifest.images.map((image) => image.arch)).toStrictEqual(['x86_64']);
});

test('it keeps the architecture an image of a manifest names', () => {
  const stored = `{"version":1,"runId":"run","createdAt":"2026-10-01T00:00:00Z","imps":[],
    "images":[{"name":"ubuntu","ref":"ubuntu:latest","digest":"sha256:ubuntu","arch":"arm64",
    "sizeBytes":6,"dir":"images/ubuntu"}]}`;

  const manifest = BackupManifestSchema.parse(JSON.parse(stored));

  expect(manifest.images.map((image) => image.arch)).toStrictEqual(['arm64']);
});
