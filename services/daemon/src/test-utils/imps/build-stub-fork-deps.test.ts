import { expect, test } from 'bun:test';
import { buildStubForkDeps } from './build-stub-fork-deps';

test('it refuses each call, as no test that takes it makes a fork', () => {
  const deps = buildStubForkDeps();

  expect(() => deps.readDiskState('disk-1')).toThrowWithMessage(Error, 'This test makes no fork.');
});
