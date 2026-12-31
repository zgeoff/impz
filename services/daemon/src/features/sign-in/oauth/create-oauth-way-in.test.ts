import { expect, onTestFinished, test } from 'bun:test';
import invariant from 'tiny-invariant';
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
    hostId: 'test',
    db: database.db,
    rootToken: 'a-root-token-of-this-test',
    now: Date.now,
    onRemove: revocations.revoke,
    removeGrants: () => Promise.resolve(),
    isFileKey: () => false,
  });

  const oauth = await createImpdMcpAuth({
    hostId: 'test',
    db: database.db,
    tokens,
    revocations,
    config: { origin: 'https://imp.example', host: 'imp.example', port: 7171, serviceFiles: null },
    now: Date.now,
  });

  onTestFinished(() => oauth.admin.close());

  const server = oauth.server;

  invariant(server);

  return { oauth, server, logs: captureImpdLogs() };
}

test.each(['Bearer', 'bearer'])(
  'it finds the caller of a grant’s token under the scheme %s',
  async (scheme) => {
    const ctx = await setupTest();
    const grant = await seedOAuthGrant(ctx.server, { scope: 'read', imps: ['dev-*'] });

    const answer = await createOAuthWayIn(ctx.oauth)({
      listener: 'public',
      peer: null,
      cookie: false,
    }).authenticate(
      new Request('https://imp.example/mcp', {
        headers: { authorization: `${scheme} ${grant.accessToken}` },
      }),
    );

    expect(answer).toMatchObject({
      kind: 'principal',
      principal: { kind: 'oauth', credentialId: grant.grantID },
    });
  },
);

test('it refuses a token whose grant went after the token was checked', async () => {
  const ctx = await setupTest();
  const grant = await seedOAuthGrant(ctx.server, { scope: 'read', imps: ['dev-*'] });

  const wayIn = createOAuthWayIn({
    server: ctx.server,
    readCaller: async (access) => {
      await ctx.oauth.admin.grants.revoke(grant.grantID);

      return ctx.oauth.readCaller(access);
    },
  });

  const answer = await wayIn({ listener: 'public', peer: null, cookie: false }).authenticate(
    new Request('https://imp.example/mcp', {
      headers: { authorization: `Bearer ${grant.accessToken}` },
    }),
  );

  expect(answer).toStrictEqual({
    kind: 'refused',
    message: 'the grant or its approving token is gone',
  });
});

test('it refuses an unknown token, and logs that without the token', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn(ctx.oauth)({
    listener: 'public',
    peer: null,
    cookie: false,
  }).authenticate(
    new Request('https://imp.example/mcp', { headers: { authorization: 'Bearer some-token' } }),
  );

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'refused', message: 'the access token is unknown, expired or revoked' },
    logs: ['WARNING impd.oauth bearer rejected (invalid_token) at /mcp for -'],
  });
});

test('it refuses an authorization header with no bearer token, and logs that', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn(ctx.oauth)({
    listener: 'public',
    peer: null,
    cookie: false,
  }).authenticate(
    new Request('https://imp.example/mcp', { headers: { authorization: 'Basic dXNlcg==' } }),
  );

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'refused', message: 'the authorization header holds no bearer token' },
    logs: ['WARNING impd.oauth bearer rejected (malformed) at /mcp for -'],
  });
});

test('it stands aside for a request with no authorization header, and logs that', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn(ctx.oauth)({
    listener: 'public',
    peer: null,
    cookie: false,
  }).authenticate(new Request('https://imp.example/mcp'));

  expect({ answer, logs: ctx.logs }).toStrictEqual({
    answer: { kind: 'absent' },
    logs: ['WARNING impd.oauth bearer rejected (missing) at /mcp for -'],
  });
});

test('it stands aside on an impd with no public address', async () => {
  const ctx = await setupTest();

  const answer = await createOAuthWayIn({ server: null, readCaller: ctx.oauth.readCaller })({
    listener: 'public',
    peer: null,
    cookie: false,
  }).authenticate(
    new Request('https://imp.example/mcp', { headers: { authorization: 'Bearer some-token' } }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});
