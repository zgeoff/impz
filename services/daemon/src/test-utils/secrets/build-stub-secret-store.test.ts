import { expect, test } from 'bun:test';
import { buildStubSecretStore } from './build-stub-secret-store';

test('it fails a call on a secret', async () => {
  const store = buildStubSecretStore();

  await expect(store.refreshSecret('gh')).rejects.toThrow('Unexpected call on a secret.');
});
