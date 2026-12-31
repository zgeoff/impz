import { expect, test } from 'bun:test';
import { exportImp } from '../../core/definition/export-imp';
import { buildMockDefinition } from '../../test-utils/imps/build-mock-definition';
import { pickRestoredImage } from './pick-restored-image';
import type { RestorableImage } from './types';

test.each([
  {
    title: 'the image that came back under another name',
    imageName: 'base',
    ref: { kind: 'saved', digest: 'sha256:1234567890' },
    names: new Map([['sha256:1234567890', 'base-12345678']]),
    image: { name: 'base-12345678', arch: 'arm64', digest: 'sha256:1234567890' },
  },
  {
    title: 'the image that failed, by the name the backup has for it',
    imageName: 'base',
    ref: { kind: 'saved', digest: 'sha256:1234567890' },
    names: new Map<string, string>(),
    image: { name: 'base', arch: 'arm64', digest: null },
  },
  {
    title: 'an image the backup does not hold, by the name the imp has for it',
    imageName: 'image-abcdef01',
    ref: { kind: 'missing' },
    names: new Map([['sha256:1234567890', 'base']]),
    image: { name: 'image-abcdef01', arch: 'x86_64', digest: null },
  },
  {
    title: 'an image that was absent when the backup ran, by the name it had',
    imageName: 'gone',
    ref: { kind: 'absent' },
    names: new Map([['sha256:1234567890', 'base']]),
    image: { name: 'gone', arch: 'x86_64', digest: null },
  },
] as const)('it names $title', (row) => {
  const saved: RestorableImage = {
    filesID: 'im-base',
    name: 'base',
    ref: 'base:latest',
    digest: 'sha256:1234567890',
    source: 'oci',
    sourceImp: null,
    arch: 'arm64',
    sizeBytes: 1,
    directory: 'images/base',
  };

  const image = pickRestoredImage(
    {
      image: row.ref,
      copy: exportImp('kept', buildMockDefinition({ imageName: row.imageName }), {}),
    },
    { images: [saved], names: row.names, hostArch: 'x86_64' },
  );

  expect(image).toStrictEqual(row.image);
});
