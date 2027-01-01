import { expect, test } from 'bun:test';
import { buildStubImpsAPIWiring } from './build-stub-imps-api-wiring';

test('it refuses each call, as no test that takes it calls an imp', () => {
  const wiring = buildStubImpsAPIWiring();

  expect(() => wiring.imps.startImp({ kind: 'name', name: 'dev' })).toThrowWithMessage(
    Error,
    'This test sends no call on an imp.',
  );
});
