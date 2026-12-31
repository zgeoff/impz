import { expect, test } from 'bun:test';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import { createRevocations } from '../../../services/access/auth/revocations';
import { loadTokenStore } from '../../../services/access/auth/token-store';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { createDashboardSessions } from './create-dashboard-sessions';
import { buildSessionValue } from './session-cookie';

async function setupTest() {
  const database = await createTestDatabase();

  const tokens = await loadTokenStore({
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    db: database.db,
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: () => {},
    isFileKey: () => false,
  });

  return { tokens, revocations: createRevocations() };
}

test('it takes a same-origin session as its token, with the token’s scope and the session’s expiry', async () => {
  const ctx = await setupTest();

  const made = await ctx.tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
  );

  expect(answer).toStrictEqual({
    kind: 'principal',
    principal: {
      id: { iss: 'host:test', sub: `token:${tokenId}` },
      kind: 'dashboard',
      display: 'viewer',
      leaseDisplay: 'viewer',
      grants: [{ scope: 'read', on: 'all' }],
      grantable: [],
      imageRefPrefix: null,
      credentialId: tokenId,
      revokedBy: [tokenId, expect.toStartWith('dashboard:')],
      expiresAt: 1_800_000_060_000,
      ownCredential: { id: expect.toStartWith('dashboard:'), readLive: expect.toBeFunction() },
      impId: null,
      canOwn: true,
    },
  });
});

test('it takes the live session behind an ended one', async () => {
  const ctx = await setupTest();

  const made = await ctx.tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const ended = sessions.buildSession(ROOT_TOKEN_ID);
  const live = sessions.buildSession(tokenId);

  for (const session of sessions.readSessions([ended])) {
    ctx.revocations.revoke(session.id);
  }

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${ended}; imp_session=${live}`,
      },
    }),
  );

  expect(answer).toMatchObject({ kind: 'principal', principal: { credentialId: tokenId } });
});

test('#readSessions leaves out a value that impd did not sign, and an expired session', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const read = sessions.readSessions([
    'planted',
    buildSessionValue('another-secret', { tokenId: 'root', expiresAt: 1_800_000_060_000 }),
    buildSessionValue('root-secret', { tokenId: 'root', expiresAt: 1_800_000_000_000 }),
    buildSessionValue('root-secret', { tokenId: 'root', expiresAt: 1_800_000_060_000 }),
  ]);

  expect(read).toStrictEqual([
    { id: expect.toStartWith('dashboard:'), expiresAtMs: 1_800_000_060_000 },
  ]);
});

test('it takes the session of a root login as root, from the page that logged in', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${sessions.buildSession(ROOT_TOKEN_ID)}`,
      },
    }),
  );

  expect(answer).toMatchObject({
    kind: 'principal',
    principal: { kind: 'dashboard', id: { sub: 'token:root' }, expiresAt: 1_802_592_000_000 },
  });
});

test('it takes no session at its expiry', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_060_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId: ROOT_TOKEN_ID, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('it takes no session whose token was removed', async () => {
  const ctx = await setupTest();

  const made = await ctx.tokens.create(
    { name: 'viewer', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await ctx.tokens.remove('viewer');

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${buildSessionValue('root-secret', { tokenId, expiresAt: 1_800_000_060_000 })}`,
      },
    }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('it takes no v1 session from before named tokens', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: 'imp_session=v1.1800000060000.c2lnbmF0dXJl',
      },
    }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('it finds the real session behind a bad one an imp planted first', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=planted; imp_session=${sessions.buildSession(ROOT_TOKEN_ID)}`,
      },
    }),
  );

  expect(answer).toMatchObject({ kind: 'principal', principal: { kind: 'dashboard' } });
});

test('it takes no session from another port of the same host', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: true }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-site',
        cookie: `imp_session=${sessions.buildSession(ROOT_TOKEN_ID)}`,
      },
    }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});

test('it takes no session on a route where cookies do not count', async () => {
  const ctx = await setupTest();

  const sessions = createDashboardSessions({
    tokens: ctx.tokens,
    revocations: ctx.revocations,
    rootToken: 'root-secret',
    now: () => 1_800_000_000_000,
  });

  const answer = await sessions.wayIn({ listener: 'api', peer: null, cookie: false }).authenticate(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: {
        host: 'imp:7070',
        'sec-fetch-site': 'same-origin',
        cookie: `imp_session=${sessions.buildSession(ROOT_TOKEN_ID)}`,
      },
    }),
  );

  expect(answer).toStrictEqual({ kind: 'absent' });
});
