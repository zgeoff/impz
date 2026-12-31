import { expect, test } from 'bun:test';
import { buildStubPolicyCalls } from './build-stub-policy-calls';

test('it rejects a policy call that a test did not expect', async () => {
  const calls = buildStubPolicyCalls();

  await expect(calls.store.readSlot('imp-1')).rejects.toThrow('Unexpected policy call.');
});
