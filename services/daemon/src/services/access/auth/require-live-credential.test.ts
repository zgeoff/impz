import { expect, test } from 'bun:test';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/identity/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../../test-utils/identity/build-mock-token-ssh-key-record';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import {
  removeTokenRecord,
  removeTokenSshKeyRecord,
  writeTokenRecord,
} from '../storage/list-token-records';
import { requireLiveCredential } from './require-live-credential';

async function setupTest() {
  const database = await createTestDatabase();
  const storage = await openStandaloneAccessTables(database.db);

  return { db: database.db, storage };
}

test('#requireLiveCredential returns the principal with the grants its token row holds now', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({
    grants: [{ scope: 'read', on: 'all' }],
  });

  await writeTokenRecord(ctx.storage, token, []);

  const principal = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const live = await requireLiveCredential(ctx.db, principal, 1000);

  expect(live).toStrictEqual({
    principal: { ...principal, grants: [{ scope: 'read', on: 'all' }] },
    nowMs: 1000,
  });
});

test('#requireLiveCredential refuses a token whose row was removed with UNAUTHORIZED', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);
  await removeTokenRecord(ctx.storage, token.id);

  const principal = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
  });

  await expect(requireLiveCredential(ctx.db, principal, 1000)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    message: 'the token behind this call was removed',
  });
});

test('#requireLiveCredential refuses a token past its expiry with FORBIDDEN', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const principal = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    expiresAt: 1000,
    display: 'ci',
  });

  await expect(requireLiveCredential(ctx.db, principal, 1000)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'token ci has expired',
  });
});

test('#requireLiveCredential refuses an ssh key whose row was removed while its token stays', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.storage, token, [key]);
  await removeTokenSshKeyRecord(ctx.storage, key.id);

  const principal = buildMockPrincipal({
    kind: 'ssh',
    credentialId: key.id,
    revokedBy: [token.id, key.id],
  });

  await expect(requireLiveCredential(ctx.db, principal, 1000)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#requireLiveCredential refuses a credential that its way in answers has ended', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({
    kind: 'oauth',
    credentialId: 'grant-gone',
    revokedBy: ['grant-gone'],
    ownCredential: { id: 'grant-gone', readLive: () => Promise.resolve(false) },
  });

  await expect(requireLiveCredential(ctx.db, principal, 1000)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('#requireLiveCredential keeps a caller with no row live', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({ kind: 'tailnet', revokedBy: [] });

  const live = await requireLiveCredential(ctx.db, principal, 1000);

  expect(live).toStrictEqual({ principal, nowMs: 1000 });
});
