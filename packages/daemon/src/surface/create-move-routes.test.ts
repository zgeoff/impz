import { expect, test } from 'bun:test';
import { call as callProcedure } from '@orpc/server';
import { readImpById } from '../platform/db/list-imps';
import { removeTokenRecord } from '../platform/db/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../test-utils/identity/build-removed-after-access-principal';
import { createUbuntuImage, setupMoveHosts } from '../test-utils/imp-ops/create-move-hosts';
import { runSql } from '../test-utils/platform/run-sql';

async function setupTest() {
  const hosts = await setupMoveHosts({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    target: { env: { IMP_MOVE_SETS: 'true' } },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  const created = await hosts.source.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await hosts.source.client.tokens.create({ name: 'manager', scope: 'manage' });

  const row = await hosts.source.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'manager')
    .executeTakeFirstOrThrow();

  return { ...hosts, tokenId: row.id, impId: created.id };
}

test('#moves.send over a set refuses a credential that was removed after the access check, and leaves the imp running', async () => {
  const ctx = await setupTest();

  const removed = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({ credentialId: ctx.tokenId, revokedBy: [ctx.tokenId] }),
    () => removeTokenRecord(ctx.source.db, ctx.tokenId),
  );

  const sending = callProcedure(
    ctx.source.impd.api.router.moves.send,
    { name: 'dev', to: ctx.targetIssuer },
    { context: { principal: removed, ends: null }, path: ['moves', 'send'] },
  );

  expect(sending).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([sending]);

  const imp = await readImpById(ctx.source.db, ctx.impId);

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});

test('#moves.send over a set refuses an imp that left its approved project after the access check, and leaves the imp running', async () => {
  const ctx = await setupTest();

  const moved = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({ credentialId: ctx.tokenId, revokedBy: [ctx.tokenId] }),
    () => runSql(ctx.source.db, "UPDATE imps SET project = 'elsewhere' WHERE name = 'dev'"),
  );

  const sending = callProcedure(
    ctx.source.impd.api.router.moves.send,
    { name: 'dev', to: ctx.targetIssuer },
    { context: { principal: moved, ends: null }, path: ['moves', 'send'] },
  );

  expect(sending).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([sending]);

  const imp = await readImpById(ctx.source.db, ctx.impId);

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});
