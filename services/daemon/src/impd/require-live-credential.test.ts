import { expect, test } from 'bun:test';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/services/build-mock-token-record';
import { removeTokenRecord } from '../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../test-utils/services/write-token-record';
import { requireLiveCredential } from './require-live-credential';

test('it answers with the grants that the token of the caller holds now', async () => {
  const database = await createTestDatabase();

  const token = buildMockTokenRecord({ grants: [{ scope: 'read', on: 'all' }] });

  await writeTokenRecord(database.db, token, []);

  const principal = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const live = await requireLiveCredential(database.db, principal, 1000);

  expect(live).toStrictEqual({
    principal: { ...principal, grants: [{ scope: 'read', on: 'all' }] },
    nowMs: 1000,
  });
});

test('it refuses a token that was removed after the call began', async () => {
  const database = await createTestDatabase();

  const token = buildMockTokenRecord();

  await writeTokenRecord(database.db, token, []);

  const principal = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  await removeTokenRecord(database.db, token.id);

  await expect(requireLiveCredential(database.db, principal, 1000)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});
