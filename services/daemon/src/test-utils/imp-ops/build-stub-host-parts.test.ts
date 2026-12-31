import { expect, test } from 'bun:test';
import { buildStubHostParts } from './build-stub-host-parts';

test('it reads the images that a backup names', () => {
  const image = { filesID: 'im-1', name: 'cedar', digest: 'sha256:cedar', arch: 'arm64' };

  expect(buildStubHostParts().images.parse([image])?.images).toStrictEqual([
    { filesID: 'im-1', name: 'cedar', digest: 'sha256:cedar', arch: 'arm64' },
  ]);
});

test('it answers null for a value that is no list of images', () => {
  expect(buildStubHostParts().images.parse({ form: 'newer' })).toBeNull();
});
