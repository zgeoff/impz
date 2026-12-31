import { expect, test } from 'bun:test';
import { collectBackupImages } from './collect-backup-images';

test('it keeps two names of one image as two images', () => {
  const one = {
    id: 'im-1',
    name: 'one',
    ref: 'imp/base:latest',
    digest: 'sha256:1111',
    source: 'oci',
    arch: 'x86_64',
    sourceImp: null,
    sourceImpID: null,
    sizeBytes: 1,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    storageKey: 'sha256:1111',
  } as const;

  const two = { ...one, name: 'two' };

  expect(collectBackupImages([one, two], [])).toStrictEqual([one, two]);
});

test('it adds an image that lost its last name but two imps still hold once, under its own ID', () => {
  const image = {
    id: 'im-1',
    kind: 'image',
    ref: 'imp/base:latest',
    digest: 'sha256:1111',
    receivedDigest: null,
    source: 'oci',
    arch: 'arm64',
    sourceImp: null,
    sourceImpID: null,
    sizeBytes: 1,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    lastUsedAt: new Date('2026-10-01T00:00:00Z'),
    isPinned: false,
    storageKey: 'sha256:1111',
  } as const;

  const user = { imp: { image }, held: new Set(['im-1']) };

  expect(collectBackupImages([], [user, user])).toStrictEqual([{ ...image, name: 'im-1' }]);
});

test('it leaves out an image whose files the host no longer has', () => {
  const image = {
    id: 'im-1',
    kind: 'image',
    ref: 'imp/base:latest',
    digest: 'sha256:1111',
    receivedDigest: null,
    source: 'oci',
    arch: 'x86_64',
    sourceImp: null,
    sourceImpID: null,
    sizeBytes: 1,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    lastUsedAt: new Date('2026-10-01T00:00:00Z'),
    isPinned: false,
    storageKey: 'sha256:1111',
  } as const;

  expect(collectBackupImages([], [{ imp: { image }, held: new Set() }])).toStrictEqual([]);
});
