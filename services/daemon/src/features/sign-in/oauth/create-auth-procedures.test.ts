import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTempDir } from '@zgeoff/testing/fs';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { seedOAuthGrant } from '../test-utils/seed-oauth-grant';
import { seedTokenOAuthGrant } from '../test-utils/seed-token-oauth-grant';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = createTempDir('impd-oauth-').path;

  // impd keeps the wall clock, because the OAuth server checks its tokens against it
  const startImpd = async (databasePath = join(dataDir, 'impd.sqlite')) => {
    const harness = await startTestImpd(stack, {
      dataDir,
      openDatabase: (now) => openSharedDatabase(databasePath, now),
      env: {
        IMP_MCP_PUBLIC_URL: 'http://127.0.0.1:7171',
        IMP_MCP_PUBLIC_PORT: String(claimFreePorts(1).take()),
      },
    });

    const server = harness.impd.oauth.server;

    invariant(server);

    const refresh = (clientID: string, refreshToken: string) =>
      server.routes.token(
        new Request(`${server.issuer}${server.paths.machine.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientID,
            resource: server.resource,
          }),
        }),
        { socketAddress: null, connectingIP: null, userAgent: null },
      );

    return Object.assign(harness, {
      refresh,
      seed: {
        grant: () => seedOAuthGrant(server, { scope: 'exec', imps: ['*'] }),

        // the token went and impd died before it ended the grant
        lostGrant: () =>
          seedTokenOAuthGrant(server, harness.db, {
            scope: 'exec',
            imps: null,
            tokenID: 'removed-token',
          }),
      },
    });
  };

  return { startImpd };
}

test('it ends the grants of a removed client before the call answers', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd();
  const removed = await impd.seed.grant();
  const other = await impd.seed.grant();

  const open = impd.impd.revocations.readSignal(removed.grantID);

  await impd.client.auth.client.remove({ client: removed.clientID });

  expect({
    isOpenEnded: open?.aborted,
    isOtherRevoked: impd.impd.revocations.isRevoked(other.grantID),
    grants: await impd.client.auth.grant.list(),
  }).toStrictEqual({
    isOpenEnded: true,
    isOtherRevoked: false,
    grants: [expect.objectContaining({ id: other.grantID })],
  });
});

test('it leaves a grant out of the list once the token that approved it is gone', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd();

  await impd.seed.lostGrant();

  const kept = await impd.seed.grant();
  const listed = await impd.client.auth.grant.list();

  expect(listed).toStrictEqual([expect.objectContaining({ id: kept.grantID })]);
});

test('it removes a grant whose token is gone in the hourly pass, and keeps the others', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd();

  await impd.seed.lostGrant();

  const kept = await impd.seed.grant();

  await impd.tickers.fire('sign-in.expiry');

  const stored = await impd.impd.oauth.admin.grants.list();

  expect(stored.map((grant) => String(grant.grantID))).toStrictEqual([kept.grantID]);
});

test('it closes the library after the public listener when impd stops', async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd();
  const steps = await impd.impd.stop({ sleepImps: false });

  const order = steps.filter((step) => ['public-mcp', 'oauth'].includes(step.step));

  expect(order).toStrictEqual([
    { step: 'public-mcp', outcome: 'stopped' },
    { step: 'oauth', outcome: 'stopped' },
  ]);
});

test("it keeps a client signed in when impd starts on a backup's copy of the database", async () => {
  const ctx = setupTest();

  const impd = await ctx.startImpd();
  const grant = await impd.seed.grant();
  const copy = await impd.client.system.copyDatabase({ name: 'sign-in' });

  await impd.impd.stop({ sleepImps: false });

  const restored = await ctx.startImpd(copy.path);
  const access = await restored.impd.oauth.server?.verify(grant.accessToken);
  const refreshed = await restored.refresh(grant.clientID, grant.refreshToken);

  expect({ access, refresh: refreshed.status }).toStrictEqual({
    access: expect.objectContaining({ grantID: grant.grantID }),
    refresh: 200,
  });
});
