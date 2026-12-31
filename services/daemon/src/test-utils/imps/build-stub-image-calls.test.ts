import { expect, test } from 'bun:test';
import { buildStubImageCalls } from './build-stub-image-calls';

test('it refuses each call, as no test that takes it makes an image call', () => {
  const calls = buildStubImageCalls();

  expect(() => calls.nowMs()).toThrowWithMessage(Error, 'This test makes no image call.');
});
