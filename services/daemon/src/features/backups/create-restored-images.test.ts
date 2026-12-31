import { expect, test } from 'bun:test';
import { createRestoredImages } from './create-restored-images';

test('it uses an image that is here when the disk has no room to download it', async () => {
  const result = await createRestoredImages(
    {
      restic: { restore: () => Promise.reject(new Error('nothing is to be downloaded')) },
      withRoom: () => Promise.reject(new Error('the disk is full')),
      readName: () => Promise.resolve('base-here'),
      requireFreeName: () => Promise.resolve(),
      createImage: () => Promise.reject(new Error('nothing is to be made')),
    },
    {
      point: { id: 'snap1', time: new Date('2026-10-02T00:00:00Z'), paths: [], tags: [] },
      base: '',
      images: [
        {
          name: 'base',
          ref: 'base:latest',
          digest: 'sha256:1234567890',
          source: 'oci',
          sourceImp: null,
          arch: 'x86_64',
          sizeBytes: 1,
          filesID: 'im-base',
          directory: 'images/base',
        },
      ],
      imps: [],
      isEveryImage: true,
      workDir: '',
    },
  );

  expect(result).toStrictEqual({
    names: new Map([['sha256:1234567890', 'base-here']]),
    failed: [],
  });
});
