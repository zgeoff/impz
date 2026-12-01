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

test('it reads an imp from a manifest written before cloned digests with no cloned digest', () => {
  const result = BackupManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        // oxlint-disable-next-line zgeoff/no-abbreviated-names -- a key of the manifest that backups store
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.data?.imps[0]?.clonedDigest).toBeUndefined();
  expect(result.data?.imps[0]?.imageDigest).toBe('sha256:base');
});

test('it reads the cloned digest a manifest records for an imp', () => {
  const result = BackupManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        clonedDigest: 'sha256:older',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        // oxlint-disable-next-line zgeoff/no-abbreviated-names -- a key of the manifest that backups store
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.data?.imps[0]?.clonedDigest).toBe('sha256:older');
});

test('it drops an imp field it does not know, as a manifest from a newer impd holds', () => {
  const result = BackupManifestSchema.safeParse({
    version: 1,
    runId: 'run-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    imps: [
      {
        id: 'imp-1',
        name: 'dev',
        imageDigest: 'sha256:base',
        laterField: 'sha256:older',
        vcpus: 1,
        memoryMib: 512,
        httpPort: 8080,
        state: 'stopped',
        synced: true,
        // oxlint-disable-next-line zgeoff/no-abbreviated-names -- a key of the manifest that backups store
        dir: 'imps/imp-1',
        disk: 'imps/imp-1/disk.ext4',
        checkpoints: [],
      },
    ],
    images: [],
  });

  expect(result.success).toBeTrue();
  expect(result.data?.imps[0]).not.toContainKey('laterField');
});
