import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import { readSessionCookies } from '../../../platform/http/session-cookie';
import { readSession } from './session-cookie';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: 1_800_000_000_000,
    rootToken: 'root-token',
  });

  return Object.assign(harness, {
    sendToImpd: (request: Request) => harness.impd.api.app.handle(request),
  });
}

test('#login sets a session cookie naming the token, for 30 days', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'viewer', scope: 'read' });

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: made.secret } }),
    }),
  );

  const [pair = ''] = (response.headers.get('set-cookie') ?? '').split(';');
  const [value] = readSessionCookies(pair);

  invariant(value !== undefined);

  expect(response.status).toBe(200);

  expect(readSession(value, 'root-token', ctx.now())).toStrictEqual({
    tokenId,
    expiresAt: ctx.now() + 30 * 24 * 60 * 60 * 1000,
  });
});

test('#login sets an http-only strict cookie on / over plain HTTP', async () => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: 'root-token' } }),
    }),
  );

  const cookie = Bun.Cookie.parse(response.headers.get('set-cookie') ?? '');

  expect(cookie.toJSON()).toMatchObject({
    name: 'imp_session',
    value: expect.toStartWith('v2.root.'),
    path: '/',
    maxAge: 2_592_000,
    httpOnly: true,
    sameSite: 'strict',
    secure: false,
  });
});

test.each([
  ['an https request', 'https://imp.example.com', {}],
  ['a TLS front that says so', 'http://imp:7070', { 'x-forwarded-proto': 'https' }],
])('#login sets the Secure __Host- cookie for %s', async (_kind, origin, headers) => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request(`${origin}/rpc/auth/login`, {
      method: 'POST',
      headers: {
        ...headers,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ json: { token: 'root-token' } }),
    }),
  );

  const cookie = Bun.Cookie.parse(response.headers.get('set-cookie') ?? '');

  expect(cookie.toJSON()).toMatchObject({
    name: '__Host-imp_session',
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: true,
  });
});

test.each([
  ['another origin', { origin: 'http://evil.example' }],
  ['an imp’s port on the same host', { origin: 'http://imp:20001' }],
  ['the null origin', { origin: 'null' }],
  ['a same-site page', { 'sec-fetch-site': 'same-site' }],
  ['another site', { 'sec-fetch-site': 'cross-site' }],
  ['a navigation the user typed', { 'sec-fetch-site': 'none' }],
  [
    'another site that names impd’s origin',
    { 'sec-fetch-site': 'cross-site', origin: 'http://imp:7070' },
  ],
  ['no origin and no fetch site', {}],
])('#login refuses %s', async (_kind, headers) => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: 'root-token' } }),
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(403);
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(body).toMatchObject({ json: { code: 'FORBIDDEN', message: 'cross-origin' } });
});

test('#login refuses a token that authenticates nobody', async () => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: 'wrong' } }),
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(body).toMatchObject({ json: { defined: true, code: 'UNAUTHORIZED' } });
});

test.each([
  ['without a token', JSON.stringify({ json: { secret: 'root-token' } })],
  ['that is not JSON', '{"json": {"token": "root-token"'],
])('#login refuses a body %s', async (_kind, body) => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body,
    }),
  );

  expect(response.status).toBe(400);
  expect(response.headers.get('set-cookie')).toBeNull();
});

test('#login sets no cookie for a GET, which a link on any page can send', async () => {
  const ctx = await setupTest();

  const data = encodeURIComponent(JSON.stringify({ json: { token: 'root-token' } }));

  const response = await ctx.sendToImpd(
    new Request(`http://imp:7070/rpc/auth/login?data=${data}`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    }),
  );

  expect(response.status).toBe(401);
  expect(response.headers.get('set-cookie')).toBeNull();
});

test('#login answers a failure that carries a code of its own as an internal error, and logs it', async () => {
  const ctx = await setupTest();

  const error = Object.assign(new Error('ENOENT: no such file, open /var/lib/impd/tokens'), {
    code: 'ENOENT',
  });

  const lookup = spyOn(ctx.impd.tokens, 'authenticate').mockImplementation(() => {
    throw error;
  });

  onTestFinished(() => {
    lookup.mockRestore();
  });

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: 'root-token' } }),
    }),
  );

  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({
    status: 500,
    body: {
      json: { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
    },
  });

  expect(ctx.rpcFailures).toStrictEqual([error]);
});

test('#logout clears the plain cookie over plain HTTP', async () => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/logout', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  );

  expect(response.status).toBe(200);

  expect(
    response.headers.getSetCookie().map((header) => Bun.Cookie.parse(header).toJSON()),
  ).toStrictEqual([
    expect.objectContaining({
      name: 'imp_session',
      value: '',
      path: '/',
      maxAge: 0,
      httpOnly: true,
      sameSite: 'strict',
      secure: false,
    }),
  ]);
});

test('#logout clears both cookies over HTTPS', async () => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('https://imp.example.com/rpc/auth/logout', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  );

  expect(
    response.headers.getSetCookie().map((header) => Bun.Cookie.parse(header).toJSON()),
  ).toStrictEqual([
    expect.objectContaining({ name: 'imp_session', value: '', maxAge: 0, secure: false }),
    expect.objectContaining({ name: '__Host-imp_session', value: '', maxAge: 0, secure: true }),
  ]);
});

test.each([
  ['another origin', { origin: 'http://evil.example' }],
  ['an imp’s port on the same host', { origin: 'http://imp:20001' }],
  ['the null origin', { origin: 'null' }],
  ['a same-site page', { 'sec-fetch-site': 'same-site' }],
  ['another site', { 'sec-fetch-site': 'cross-site' }],
  ['a navigation the user typed', { 'sec-fetch-site': 'none' }],
  ['no origin and no fetch site', {}],
])('#logout refuses %s, and ends nothing', async (_kind, headers) => {
  const ctx = await setupTest();

  const session = ctx.impd.dashboardSessions.buildSession(ROOT_TOKEN_ID);

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/logout', {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        cookie: `imp_session=${session}`,
      },
      body: JSON.stringify({}),
    }),
  );

  const ended = await ctx.db.selectFrom('ended_sessions').selectAll().execute();

  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toStrictEqual([]);
  expect(ended).toStrictEqual([]);
});
