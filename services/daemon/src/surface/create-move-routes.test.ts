import { expect, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { call as callProcedure } from '@orpc/server';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpById } from '../platform/db/list-imps';
import { removeTokenRecord } from '../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../test-utils/identity/build-removed-after-access-principal';
import { createUbuntuImage, setupMoveHosts } from '../test-utils/imp-ops/create-move-hosts';
import { runSql } from '../test-utils/platform/run-sql';

async function setupTest(options: Parameters<typeof setupMoveHosts>[0] = {}) {
  const hosts = await setupMoveHosts(options);

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  const created = await createReadyImp(hosts.source.client, { name: 'dev', image: 'ubuntu' });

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

  await expect(sending).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const imp = await readImpById(ctx.source.db, ctx.impId);

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});

test('#moves.send over a set hides an imp that leaves the caller’s scope after the access check and leaves it running', async () => {
  const ctx = await setupTest();

  const token = await ctx.source.client.tokens.create({
    name: 'scoped',
    scope: 'manage',
    imps: ['dev'],
  });

  const principal = ctx.source.impd.tokens.authenticate(token.secret);

  invariant(principal);

  const moved = buildRemovedAfterAccessPrincipal(principal, () =>
    runSql(ctx.source.db, "UPDATE imps SET project = 'elsewhere' WHERE name = 'dev'"),
  );

  const sending = callProcedure(
    ctx.source.impd.api.router.moves.send,
    { name: 'dev', to: ctx.targetIssuer },
    { context: { principal: moved, ends: null }, path: ['moves', 'send'] },
  );

  await expect(sending).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp dev not found',
    data: { kind: 'imp', name: 'dev' },
  });

  const imp = await readImpById(ctx.source.db, ctx.impId);

  expect({ state: imp?.state, moveState: imp?.moveState, project: imp?.project }).toStrictEqual({
    state: 'running',
    moveState: null,
    project: 'elsewhere',
  });
});

test.each(['prepare', 'facts', 'receive', 'reissue', 'resume'])(
  'it answers moves.%s, a call of the move stream, as one it does not have',
  async (call) => {
    const ctx = await setupTest();

    const answer = await ctx.source.impd.api.app.handle(
      new Request(`http://impd.test/rpc/moves/${call}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ json: { name: 'dev' } }),
      }),
    );

    expect(answer.status).toBe(404);
  },
);

test('#moves.status refuses a reader removed after the first access check on a staged imp', async () => {
  const ctx = await setupTest({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    target: { env: { IMP_MOVE_SETS: 'true' } },
    receiverHook: (request, forward) =>
      new URL(request.url).pathname.endsWith('/accept')
        ? new Promise<Response>(() => {})
        : forward(request),
  });

  await ctx.source.client.imps.stop({ name: 'dev' });
  await ctx.target.client.tokens.create({ name: 'viewer', scope: 'read', imps: ['dev'] });

  const token = await ctx.target.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'viewer')
    .executeTakeFirstOrThrow();

  ignoreRejection(
    ctx.source.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
    'the receiver holds the accept',
  );

  await waitFor(async () => {
    const status = await ctx.target.client.moves.status({ name: 'dev' });

    expect(status.receive).toBeTruthy();
  });

  const principal = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({
      credentialId: token.id,
      revokedBy: [token.id],
      grants: [{ scope: 'read', on: { names: ['dev'] } }],
    }),
    () => removeTokenRecord(ctx.target.db, token.id),
  );

  const reading = callProcedure(
    ctx.target.impd.api.router.moves.status,
    { name: 'dev' },
    { context: { principal, ends: null }, path: ['moves', 'status'] },
  );

  await expect(reading).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});
