import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { removeTokenRecord } from '../../test-utils/identity/remove-token-record';
import { writeTokenRecord } from '../../test-utils/identity/write-token-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildTargetCaller } from './build-target-caller';

test('it gives a caller whose check answers the grants that its token holds now', async () => {
  const database = await createTestDatabase();

  const token = buildMockTokenRecord({ grants: [{ scope: 'read', on: 'all' }] });

  await writeTokenRecord(database.db, token, []);

  const principal = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const caller = buildTargetCaller(principal);

  const live = await caller.requireLive(database.db, 1000);

  expect({ id: caller.id, live }).toStrictEqual({
    id: principal.id,
    live: { principal: { ...principal, grants: [{ scope: 'read', on: 'all' }] }, nowMs: 1000 },
  });
});

test('it gives a caller whose check refuses a token that was removed after the call began', async () => {
  const database = await createTestDatabase();

  const token = buildMockTokenRecord();

  await writeTokenRecord(database.db, token, []);

  const caller = buildTargetCaller(
    buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] }),
  );

  await removeTokenRecord(database.db, token.id);

  await expect(caller.requireLive(database.db, 1000)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});
