import { expect, test } from 'bun:test';
import { buildStubImageBuildDeps } from './build-stub-image-build-deps';

test('it refuses each call, as no test that takes it builds an image', () => {
  const deps = buildStubImageBuildDeps();

  expect(() => deps.nowMs()).toThrowWithMessage(Error, 'This test builds no image.');
});
