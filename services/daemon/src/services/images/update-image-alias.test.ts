import { expect, test } from 'bun:test';
import { buildImageStorage } from '../../impd/build-image-storage';
import { createImage } from '../../impd/images/create-image';
import { readImageByAlias } from '../../impd/images/read-image-by-alias';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { writeTokenRecord } from '../../test-utils/identity/write-token-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { requireLiveCredential } from '../access/auth/require-live-credential';
import { updateImageAlias } from './update-image-alias';

test('it refuses a caller whose token row is gone, and sets no alias', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const aliasing = updateImageAlias(buildImageStorage(ctx.db), 'agent', 'base', {
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(aliasing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const found = await readImageByAlias(ctx.db, 'agent');

  expect(found).toBeUndefined();
});

test('it reads the caller first in the transaction that writes the alias', async () => {
  const ctx = await createTestDatabase();

  await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await updateImageAlias(buildImageStorage(ctx.db), 'agent', 'base', {
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('image_aliases').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});
