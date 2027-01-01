import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportImp } from '../../core/definition/export-imp';
import { buildBackupPorts } from '../../impd/build-backup-ports';
import type { ImageArtifactRecord } from '../../services/images/storage/create-image';
import { buildMockCheckpointRecord } from '../../test-utils/imp-ops/build-mock-checkpoint-record';
import { buildMockDefinition } from '../../test-utils/imps/build-mock-definition';
import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import { readBackupManifest } from './read-backup-manifest';
import type { ArchivedImp } from './read-backup-manifest';
import type { HeldHostParts, SavedImage } from './types';

function setupTest() {
  const treePath = mkdtempSync(join(tmpdir(), 'impd-backup-manifest-'));

  onTestFinished(() => {
    rmSync(treePath, { recursive: true, force: true });
  });

  const writeFile = (path: string): void => {
    mkdirSync(dirname(join(treePath, path)), { recursive: true });
    writeFileSync(join(treePath, path), 'disk');
  };

  const image: ImageArtifactRecord = {
    id: 'im-1',
    kind: 'template',
    ref: 'cedar:latest',
    digest: 'sha256:0123456789abcdef',
    receivedDigest: null,
    source: 'imp',
    sourceImpID: 'imp-9',
    arch: 'arm64',
    sizeBytes: 6,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    lastUsedAt: new Date('2026-10-01T00:00:00Z'),
    isPinned: false,
    storageKey: 'sha256:0123456789abcdef',
  };

  const saved: SavedImage = { filesID: 'im-1', name: 'cedar', digest: image.digest, arch: 'arm64' };

  // the part of images of a host that holds the files of each image
  const buildHost = (images: readonly SavedImage[]): HeldHostParts => ({
    images,
    parts: {
      images: {
        value: images.map((each) => ({ ...each })),
        files: images.map((each) => ({
          id: each.filesID,
          digest: each.digest,
          storageKey: each.digest,
          origin: 'imp-9',
          createdAtMs: image.createdAt.getTime(),
        })),
      },
    },
  });

  const archived: ArchivedImp = {
    imp: {
      definition: buildMockDefinition({ imageName: 'cedar', imageDigest: image.digest }),
      parts: {
        grants: { grants: [], filteredGrants: [], scopedGrants: [] },
        'network-policy': { mode: 'open', allow: [], networks: [] },
      },
      left: [],
      checkpoints: [],
      image,
    },
    disk: {
      id: 'bk-1',
      state: 'stopped',
      needsNewIdentity: true,
      isSynced: true,
      createdAtMs: 7,
    },
  };

  const ports = buildBackupPorts({ dataDir: treePath, guestArch: 'arm64' });

  return {
    treePath,
    writeFile,
    image,
    saved,
    buildHost,
    archived,
    exportCopy: ports.copies.exportCopy,
  };
}

test('it describes each imp, checkpoint and image whose files are up', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));
  ctx.writeFile(BACKUP_TREE.buildCheckpointDisk('imp-1', 'cp-1'));
  ctx.writeFile(join(BACKUP_TREE.buildImageDir(ctx.image.digest), 'rootfs.ext4'));

  const checkpoint = buildMockCheckpointRecord({
    id: 'cp-1',
    label: 'seed',
    diskBytes: 4096,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    identity: { origin: 'imp-1', wasPending: false },
  });

  const manifest = readBackupManifest({
    tree: {
      impIds: new Set(['imp-1']),
      checkpointIds: new Set(['cp-1']),
      imageDigests: new Set([ctx.image.digest]),
    },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([
      ['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, checkpoints: [checkpoint] } }],
    ]),
    host: ctx.buildHost([ctx.saved]),
    excluded: [{ id: 'imp-2', project: null, name: 'scratch' }],
    skipped: [{ id: 'imp-3', project: null, name: 'busy', why: 'being created' }],
    database: null,
  });

  const copy = exportImp(
    'kept',
    buildMockDefinition({
      imageName: 'cedar',
      imageDigest: ctx.image.digest,
      needsNewIdentity: true,
    }),
    {
      grants: { grants: [], filteredGrants: [], scopedGrants: [] },
      'network-policy': { mode: 'open', allow: [], networks: [] },
      checkpoints: { pins: 0, list: [{ files: 'cp-1', label: 'seed' }] },
    },
  );

  expect(manifest).toStrictEqual({
    version: 2,
    imps: [
      {
        id: 'imp-1',
        copy: copy.toJson(),
        state: 'stopped',
        isSynced: true,
        disk: {
          id: 'bk-1',
          path: 'imps/imp-1/disk/rootfs.ext4',
          origin: 'imp-1',
          wasPending: true,
          diskBytes: 8_589_934_592,
          usedBytes: expect.toBePositive(),
          createdAtMs: 7,
        },
        files: [
          {
            id: 'cp-1',
            path: 'imps/imp-1/checkpoints/cp-1/rootfs.ext4',
            origin: 'imp-1',
            wasPending: false,
            diskBytes: 4096,
            usedBytes: expect.toBePositive(),
            createdAtMs: Date.parse('2026-10-01T00:00:00Z'),
          },
        ],
      },
    ],
    excluded: [{ id: 'imp-2', project: null, name: 'scratch' }],
    skipped: [{ id: 'imp-3', project: null, name: 'busy', why: 'being created' }],
    hostParts: {
      images: {
        value: [
          {
            filesID: 'im-1',
            name: 'cedar',
            digest: 'sha256:0123456789abcdef',
            arch: 'arm64',
          },
        ],
        files: [
          {
            id: 'im-1',
            path: 'images/0123456789abcdef/rootfs.ext4',
            origin: 'imp-9',
            wasPending: false,
            diskBytes: 4,
            usedBytes: expect.toBePositive(),
            createdAtMs: Date.parse('2026-10-01T00:00:00Z'),
          },
        ],
      },
    },
    database: null,
  });
});

test('it leaves out a checkpoint whose files are gone, and records that in the copy of the imp', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));

  const checkpoint = buildMockCheckpointRecord({ id: 'cp-1' });

  const manifest = readBackupManifest({
    tree: { impIds: new Set(['imp-1']), checkpointIds: new Set(), imageDigests: new Set() },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([
      ['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, checkpoints: [checkpoint] } }],
    ]),
    host: ctx.buildHost([]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([
    {
      copy: {
        parts: { checkpoints: { list: [] } },
        left: [{ what: 'checkpoints', why: 'The host had lost the files of cp-1.' }],
      },
      files: [],
    },
  ]);
});

test('it records an imp whose image the host holds no copy of', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));

  const manifest = readBackupManifest({
    tree: { impIds: new Set(['imp-1']), checkpointIds: new Set(), imageDigests: new Set() },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([
      ['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, image: undefined } }],
    ]),
    host: ctx.buildHost([]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([
    {
      copy: {
        definition: { imageName: 'cedar' },
        left: [{ what: 'image', why: 'The host held no copy of the image.' }],
      },
    },
  ]);
});

test('it names an imp’s image by its files, not by a name that went to another image', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));
  ctx.writeFile('images/fedcba9876543210/rootfs.ext4');
  ctx.writeFile('images/0123456789abcdef/rootfs.ext4');

  const other = { ...ctx.saved, filesID: 'im-2', digest: 'sha256:fedcba9876543210' };

  const manifest = readBackupManifest({
    tree: {
      impIds: new Set(['imp-1']),
      checkpointIds: new Set(),
      imageDigests: new Set([other.digest, ctx.image.digest]),
    },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([['imp-1', ctx.archived]]),
    host: ctx.buildHost([other, { ...ctx.saved, name: 'im-1' }]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([{ copy: { definition: { imageName: 'im-1' } } }]);
});

test('it links an imp to its own files, not to another image under the digest it was made from', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));
  ctx.writeFile('images/fedcba9876543210/rootfs.ext4');
  ctx.writeFile('images/0123456789abcdef/rootfs.ext4');

  const own = {
    ...ctx.image,
    id: 'im-2',
    digest: 'sha256:fedcba9876543210',
    storageKey: 'sha256:fedcba9876543210',
  };

  const manifest = readBackupManifest({
    tree: {
      impIds: new Set(['imp-1']),
      checkpointIds: new Set(),
      imageDigests: new Set([own.digest, ctx.image.digest]),
    },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, image: own } }]]),
    host: ctx.buildHost([
      ctx.saved,
      { ...ctx.saved, filesID: own.id, name: 'birch', digest: own.digest },
    ]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([{ copy: { definition: { imageName: 'birch' } } }]);
});

test('it links an imp to no image when its own is gone and its name went to another image', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));
  ctx.writeFile('images/fedcba9876543210/rootfs.ext4');

  const other = { ...ctx.saved, filesID: 'im-2', digest: 'sha256:fedcba9876543210' };

  const manifest = readBackupManifest({
    tree: {
      impIds: new Set(['imp-1']),
      checkpointIds: new Set(),
      imageDigests: new Set([other.digest]),
    },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([
      ['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, image: undefined } }],
    ]),
    host: ctx.buildHost([other]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([{ copy: { definition: { imageName: 'image-01234567' } } }]);
});

test('it links an imp to its image after the image was removed and then added again', () => {
  const ctx = setupTest();

  ctx.writeFile(BACKUP_TREE.buildDisk('imp-1'));
  ctx.writeFile('images/0123456789abcdef/rootfs.ext4');

  const manifest = readBackupManifest({
    tree: {
      impIds: new Set(['imp-1']),
      checkpointIds: new Set(),
      imageDigests: new Set([ctx.image.digest]),
    },
    treePath: ctx.treePath,
    layout: BACKUP_TREE,
    buildDigestTag,
    exportCopy: ctx.exportCopy,
    archived: new Map([
      ['imp-1', { ...ctx.archived, imp: { ...ctx.archived.imp, image: undefined } }],
    ]),
    host: ctx.buildHost([{ ...ctx.saved, filesID: 'im-2' }]),
    excluded: [],
    skipped: [],
    database: null,
  });

  expect(manifest.imps).toMatchObject([{ copy: { definition: { imageName: 'cedar' }, left: [] } }]);
});
