import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import { createImpClient } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { loadOrCreateHostId } from '../platform/host/load-or-create-host-id';
import { runSql } from '../test-utils/platform/run-sql';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  const createCaller = async (options: Parameters<typeof harness.client.tokens.create>[0]) => {
    const made = await harness.client.tokens.create(options);

    return createImpClient({ url: 'http://impd.test', token: made.secret, fetch: sendRequest });
  };

  return Object.assign(harness, {
    createCaller,
    hostId: loadOrCreateHostId(harness.dataDir),
  });
}

test('#readKey answers this host’s issuer, its key with the issuer as kid, and the RFC 7638 thumbprint', async () => {
  const ctx = await setupTest();
  const answer = await ctx.client.hosts.readKey();

  expect(answer).toStrictEqual({
    issuer: `host:${ctx.hostId}`,
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: expect.stringMatching(/^[\w\-]{43}$/v),
      alg: 'EdDSA',
      use: 'sig',
      kid: `host:${ctx.hostId}`,
    },
    thumbprint: createHash('sha256')
      .update(`{"crv":"Ed25519","kty":"OKP","x":"${answer.key.x}"}`)
      .digest('base64url'),
  });
});

test('#trust then #list answers the row, with the thumbprint of its key', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const trusted = await ctx.client.hosts.trust({ name: 'cobalt', key });
  const rows = await ctx.client.hosts.list();

  expect(rows).toStrictEqual([
    {
      name: 'cobalt',
      issuer: key.kid,
      kind: 'host',
      keys: [key],
      thumbprints: [
        createHash('sha256')
          .update(`{"crv":"Ed25519","kty":"OKP","x":"${key.x}"}`)
          .digest('base64url'),
      ],
      url: null,
      isGrantsKept: false,
      createdAt: trusted.createdAt,
    },
  ]);
});

test('#trust the same name and key again changes nothing', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const first = await ctx.client.hosts.trust({ name: 'cobalt', key });
  const second = await ctx.client.hosts.trust({ name: 'cobalt', key });
  const rows = await ctx.client.hosts.list();

  expect({ second, rows }).toStrictEqual({ second: first, rows: [first] });
});

test('#trust sets isGrantsKept, #list answers it, and trusting again with another value updates it', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const absent = await ctx.client.hosts.trust({ name: 'cobalt', key });
  const kept = await ctx.client.hosts.trust({ name: 'cobalt', key, isGrantsKept: true });
  const listedKept = await ctx.client.hosts.list();
  const dropped = await ctx.client.hosts.trust({ name: 'cobalt', key });
  const listedDropped = await ctx.client.hosts.list();

  expect({
    absent: absent.isGrantsKept,
    kept: kept.isGrantsKept,
    listedKept: listedKept.map((row) => row.isGrantsKept),
    dropped: dropped.isGrantsKept,
    listedDropped: listedDropped.map((row) => row.isGrantsKept),
  }).toStrictEqual({
    absent: false,
    kept: true,
    listedKept: [true],
    dropped: false,
    listedDropped: [false],
  });
});

test('#trust stores a URL and #list answers it', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  const trusted = await ctx.client.hosts.trust({
    name: 'cobalt',
    key,
    url: 'http://100.64.0.7:7070',
  });

  const rows = await ctx.client.hosts.list();

  expect({ trusted: trusted.url, rows: rows.map((row) => row.url) }).toStrictEqual({
    trusted: 'http://100.64.0.7:7070',
    rows: ['http://100.64.0.7:7070'],
  });
});

test('#trust the same name and key with another URL refuses with CONFLICT, and keeps the first', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key, url: 'http://100.64.0.7:7070' });

  const trusting = ctx.client.hosts.trust({ name: 'cobalt', key, url: 'http://100.64.0.8:7070' });

  await expect(trusting).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([trusting]);

  const rows = await ctx.client.hosts.list();

  expect(rows.map((row) => row.url)).toStrictEqual(['http://100.64.0.7:7070']);
});

test.each([
  ['credentials', 'http://user:secret@100.64.0.7:7070'],
  ['a path', 'http://100.64.0.7:7070/move'],
  ['an address off the tailnet', 'http://192.0.2.9:7070'],
  ['a name', 'http://peer.example:7070'],
])('#trust refuses a URL with %s, and trusts no host', async (_reason, url) => {
  const ctx = await setupTest();

  const trusting = ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey(), url });

  await expect(trusting).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  await Promise.allSettled([trusting]);

  const rows = await ctx.client.hosts.list();

  expect(rows).toStrictEqual([]);
});

test('#trust refuses another key under a trusted name with CONFLICT, and keeps the first', async () => {
  const ctx = await setupTest();

  const first = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key: first });

  const trusting = ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  await expect(trusting).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([trusting]);

  const rows = await ctx.client.hosts.list();

  expect(rows.map((row) => row.keys)).toStrictEqual([[first]]);
});

test('#trust refuses a name whose stored keys cannot be read with CONFLICT, and lists no row for it', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  await runSql(ctx.db, 'UPDATE trusted_issuers SET keys = ? WHERE name = ?', ['[]', 'cobalt']);

  const trusting = ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  await expect(trusting).rejects.toMatchObject({ code: 'CONFLICT' });

  await Promise.allSettled([trusting]);

  const rows = await ctx.client.hosts.list();

  expect(rows).toStrictEqual([]);
});

test('#trust refuses a trusted issuer under another name with CONFLICT', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key });

  await expect(ctx.client.hosts.trust({ name: 'copper', key })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#trust refuses this host’s own key with BAD_REQUEST', async () => {
  const ctx = await setupTest();
  const own = await ctx.client.hosts.readKey();

  await expect(ctx.client.hosts.trust({ name: 'self', key: own.key })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test.each([
  ['a private d', Object.fromEntries([['d', 'AAAA']])],
  ['an extra member', { ext: 'yes' }],
  ['an EC key', { kty: 'EC', crv: 'P-256', alg: 'ES256' }],
  ['an RSA key', { kty: 'RSA', alg: 'RS256' }],
  ['a kid that is not host: and 32 hex digits', { kid: 'host:abc' }],
  ['an x of 31 bytes', { x: 'A'.repeat(42) }],
  ['an x with = padding', { x: `${'A'.repeat(43)}=` }],
  ['an x whose last character holds stray bits', { x: `${'A'.repeat(42)}p` }],
])('#trust refuses a key with %s, and stores nothing', async (_label, change) => {
  const ctx = await setupTest();

  const trusting = ctx.uncheckedClient.hosts.trust({
    name: 'cobalt',
    key: { ...buildMockHostKey(), ...change },
  });

  await expect(trusting).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  await Promise.allSettled([trusting]);

  const rows = await ctx.client.hosts.list();

  expect(rows).toStrictEqual([]);
});

test('#untrust removes the row', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });
  await ctx.client.hosts.untrust({ name: 'cobalt' });

  const rows = await ctx.client.hosts.list();

  expect(rows).toStrictEqual([]);
});

test('#untrust answers NOT_FOUND for a name that is not trusted', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.hosts.untrust({ name: 'cobalt' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#list sorts the rows by name', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });
  await ctx.client.hosts.trust({ name: 'amber', key: buildMockHostKey() });

  const rows = await ctx.client.hosts.list();

  expect(rows.map((row) => row.name)).toStrictEqual(['amber', 'cobalt']);
});

test('it refuses a token with manage on a project trust, untrust and list, and lets it read the key', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });

  const caller = await ctx.createCaller({
    name: 'shop-admin',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const outcomes = await Promise.allSettled([
    caller.hosts.trust({ name: 'copper', key: buildMockHostKey() }),
    caller.hosts.untrust({ name: 'cobalt' }),
    caller.hosts.list(),
    caller.hosts.readKey(),
  ]);

  const rows = await ctx.client.hosts.list();

  expect({
    refused: outcomes
      .slice(0, 3)
      .map(
        (outcome) =>
          outcome.status === 'rejected' &&
          outcome.reason instanceof Error &&
          'code' in outcome.reason &&
          outcome.reason.code === 'FORBIDDEN',
      ),
    readKey: outcomes[3]?.status,
    rows: rows.map((row) => row.name),
  }).toStrictEqual({ refused: [true, true, true], readKey: 'fulfilled', rows: ['cobalt'] });
});

test('it records the name and the issuer of a trust in its audit row, and no key', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key });

  const calls = await ctx.client.audit.calls({});

  const call = calls.find((each) => each.procedure === 'hosts.trust');

  expect(call?.detail).toBe(`cobalt ${key.kid}`);
});

test('it records the name of an untrust in its audit row', async () => {
  const ctx = await setupTest();

  await ctx.client.hosts.trust({ name: 'cobalt', key: buildMockHostKey() });
  await ctx.client.hosts.untrust({ name: 'cobalt' });

  const calls = await ctx.client.audit.calls({});

  const call = calls.find((each) => each.procedure === 'hosts.untrust');

  expect(call?.detail).toBe('cobalt');
});

test('#checkTrust answers trusted for a key it trusts, unknown for an issuer it does not, and other-key for the issuer under another key', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const stranger = buildMockHostKey();
  const swapped = buildMockHostKey({ kid: key.kid });

  await ctx.client.hosts.trust({ name: 'cobalt', key });

  const thumbprintOf = (hostKey: typeof key) =>
    createHash('sha256')
      .update(`{"crv":"Ed25519","kty":"OKP","x":"${hostKey.x}"}`)
      .digest('base64url');

  const answers = await Promise.all([
    ctx.client.hosts.checkTrust({ issuer: key.kid, thumbprint: thumbprintOf(key) }),
    ctx.client.hosts.checkTrust({ issuer: stranger.kid, thumbprint: thumbprintOf(stranger) }),
    ctx.client.hosts.checkTrust({ issuer: key.kid, thumbprint: thumbprintOf(swapped) }),
  ]);

  expect(answers).toStrictEqual([
    { trust: 'trusted' },
    { trust: 'unknown' },
    { trust: 'other-key' },
  ]);
});

test('#checkTrust answers a token that may move one imp and may not list the host', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();

  await ctx.client.hosts.trust({ name: 'cobalt', key });

  const caller = await ctx.createCaller({
    name: 'one-imp',
    scope: 'manage',
    imps: ['dev'],
  });

  const thumbprint = createHash('sha256')
    .update(`{"crv":"Ed25519","kty":"OKP","x":"${key.x}"}`)
    .digest('base64url');

  const listing = caller.hosts.list();

  await expect(listing).rejects.toMatchObject({ code: 'FORBIDDEN' });

  await expect(caller.hosts.checkTrust({ issuer: key.kid, thumbprint })).resolves.toStrictEqual({
    trust: 'trusted',
  });

  await Promise.allSettled([listing]);
});
