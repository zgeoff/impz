import { expect, test } from 'bun:test';
import { buildStubHostUpkeep } from './build-stub-host-upkeep';

test('it throws on a call of the host', () => {
  const deps = buildStubHostUpkeep();

  expect(() => deps.facts.imps.readCpuHost()).toThrowWithMessage(
    Error,
    'Unexpected host upkeep call.',
  );
});
