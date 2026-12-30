import { expect, test } from 'bun:test';
import type { ManifestImage } from './backup-manifest';
import { pickRestoredImage } from './pick-restored-image';

test.each([
  {
    title: 'the image that came back under another name',
    imp: { imageDigest: 'sha256:1234567890' },
    names: new Map([['sha256:1234567890', 'base-12345678']]),
    image: { name: 'base-12345678', arch: 'arm64' as const, isHere: true },
  },
  {
    title: 'the image that failed, by the name the backup has for it',
    imp: { imageDigest: 'sha256:1234567890' },
    names: new Map<string, string>(),
    image: { name: 'base', arch: 'arm64' as const, isHere: false },
  },
  {
    title: 'an image the backup does not hold, by its digest',
    imp: { imageDigest: 'sha256:abcdef0123' },
    names: new Map<string, string>(),
    image: { name: 'image-abcdef01', arch: 'x86_64' as const, isHere: false },
  },
  {
    title: 'an image that was absent when the backup ran, by the name it had',
    imp: { imageDigest: 'sha256:1234567890', absentImageName: 'gone' },
    names: new Map([['sha256:1234567890', 'base']]),
    image: { name: 'gone', arch: 'x86_64' as const, isHere: false },
  },
])('it names $title', (row) => {
  const saved: ManifestImage = {
    name: 'base',
    ref: 'base:latest',
    digest: 'sha256:1234567890',
    source: 'oci',
    sourceImp: null,
    arch: 'arm64',
    sizeBytes: 1,
    dir: 'images/base',
  };

  const image = pickRestoredImage(row.imp, {
    images: [saved],
    names: row.names,
    hostArch: 'x86_64',
  });

  expect(image).toStrictEqual(row.image);
});
