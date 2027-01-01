import { expect, onTestFinished, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { readRequestFacts } from '../../../api/read-request-facts';
import { buildOAuthDeps } from '../../../impd/build-oauth-deps';
import { CREDENTIAL_TOOLS } from '../../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { createRevocations } from '../../../services/access/auth/revocations';
import { loadTokenStore } from '../../../services/access/auth/token-store';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedOAuthGrant } from '../test-utils/seed-oauth-grant';
import { createImpdMcpAuth } from './create-impd-mcp-auth';
import { createOAuthWayIn } from './create-oauth-way-in';

async function setupTest() {
  const database = await createTestDatabase();

  const revocations = createRevocations();

  const tokens = await loadTokenStore({
    tools: CREDENTIAL_TOOLS,
    hostId: 'test',
    storage: await openStandaloneAccessTables(database.db),
    rootToken: 'a-root-token-of-this-test',
    now: Date.now,
    onRemove: revocations.revoke,
    removeGrants: () => Promise.resolve(),
    isFileKey: () => false,
  });

  const oauth = await createImpdMcpAuth({
    ...buildOAuthDeps(database.db),
    hostId: 'test',
    tokens,
    revocations,
    config: { origin: 'https://imp.example', host: 'imp.example', port: 7171, serviceFiles: null },
    now: Date.now,
  });

  onTestFinished(() => oauth.admin.close());

  const server = oauth.server;

  invariant(server);

  return {
    oauth,
    server,
    logs: captureImpdLogs(),
    readFacts: (headers: Readonly<Record<string, string>>) =>
      readRequestFacts(new Request('https://imp.example/mcp', { headers }), {
        listener: 'public',
        peerAddress: null,
        takesCookies: false,
      }),
  };
}

test.each(['Bearer', 'bearer'])(
  'it finds the caller of a grant’s token under the scheme %s',
  async (scheme) => {
    const ctx = await setupTest();
    const grant = await seedOAuthGrant(ctx.server, { scope: 'read', imps: ['dev-*'] });

    const answer = await createOAuthWayIn(ctx.oauth).authenticate(
      ctx.readFacts({ authorization: `${scheme} ${grant.accessToken}` }),
    );

    expect(answer).toStrictEqual({
      kind: 'principal',
      principal: {
        id: { iss: 'host:test', sub: `grant:${grant.grantID}` },
        kind: 'oauth',
        display: expect.toEndWith(`/${grant.grantID}`),
        leaseDisplay: expect.toEndWith(' via passkey'),
        grants: [{ scope: 'read', on: { names: ['dev-*'] } }],
        grantable: [],
        imageRefPrefix: null,
        credentialId: grant.grantID,
        revokedBy: [grant.grantID],
        ownCredential: { id: grant.grantID, readLive: expect.any(Function) },
        expiresAt: null,
        impId: null,
        canOwn: true,
      },
    });
  },
);

test('it refuses a token whose grant went after the token was checked', async () => {
  const ctx = await setupTest();
  const grant = await seedOAuthGrant(ctx.server, { scope: 'read', imps: ['dev-*'] });

  const wayIn = createOAuthWayIn({
    ...ctx.oauth,
    readCaller: async (access) => {
      await ctx.oauth.admin.grants.revoke(grant.grantID);

      return ctx.oauth.readCaller(access);
    },
  });

  const answer = await wayIn.authenticate(
    ctx.readFacts({ authorization: `Bearer ${grant.accessToken}` }),
  );

  expect(answer).toStrictEqual({
    kind: 'refused',
    message: 'the grant or its approving token is gone',
  });
});

test('it refuses an unknown token, and logs that without the token', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn(ctx.oauth).authenticate(
    ctx.readFacts({ authorization: 'Bearer some-token' }),
  );

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'refused', message: 'the access token is unknown, expired or revoked' },
    logs: ['WARNING impd.oauth bearer rejected (invalid_token) at /mcp for -'],
  });
});

test('it refuses an authorization header with no bearer token, and logs that', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn(ctx.oauth).authenticate(
    ctx.readFacts({ authorization: 'Basic dXNlcg==' }),
  );

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'refused', message: 'the authorization header holds no bearer token' },
    logs: ['WARNING impd.oauth bearer rejected (malformed) at /mcp for -'],
  });
});

test('it stands aside for a request with no authorization header, and logs that', async () => {
  const ctx = await setupTest();
  const answer = await createOAuthWayIn(ctx.oauth).authenticate(ctx.readFacts({}));

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'absent' },
    logs: ['WARNING impd.oauth bearer rejected (missing) at /mcp for -'],
  });
});

test('it stands aside on an impd with no public address', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn({ ...ctx.oauth, server: null }).authenticate(
    ctx.readFacts({ authorization: 'Bearer some-token' }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});
