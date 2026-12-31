import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { ROOT_TOKEN_ID } from '../../../platform/caller/constants';
import { readSessionCookies } from '../../../platform/http/session-cookie';
import { tryExecSocket } from '../../../test-utils/surface/try-exec-socket';
import { readSession } from './session-cookie';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: 1_800_000_000_000,
    rootToken: 'root-token',
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  const signIn = async (headers: Readonly<Record<string, string>> = {}) => {
    const response = await sendToImpd(
      new Request('http://imp:7070/rpc/auth/login', {
        method: 'POST',
        headers: {
          ...headers,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ json: { token: 'root-token' } }),
      }),
    );

    const [cookie = ''] = (response.headers.get('set-cookie') ?? '').split(';');

    invariant(response.ok && cookie !== '', 'The login set no cookie.');

    return cookie;
  };

  return Object.assign(harness, { sendToImpd, signIn });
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
    value: expect.toStartWith('v2.root.'),
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: true,
  });
});

test.each([
  ['plain HTTP', {}, 'imp_session=v2.root.'],
  ['a TLS front', { 'x-forwarded-proto': 'https' }, '__Host-imp_session=v2.root.'],
])('#login over %s takes its own origin with no fetch site', async (_kind, headers, start) => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/auth/login', {
      method: 'POST',
      headers: { ...headers, origin: 'http://imp:7070', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { token: 'root-token' } }),
    }),
  );

  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toStartWith(start);
});

test.each([
  ['plain HTTP', {}, ['imp_session']],
  ['a TLS front', { 'x-forwarded-proto': 'https' }, ['imp_session', '__Host-imp_session']],
])(
  '#logout over %s takes its own origin with no fetch site and no body',
  async (_kind, headers, cleared) => {
    const ctx = await setupTest();

    const response = await ctx.sendToImpd(
      new Request('http://imp:7070/rpc/auth/logout', {
        method: 'POST',
        headers: { ...headers, origin: 'http://imp:7070' },
      }),
    );

    expect(response.status).toBe(200);

    expect(
      response.headers.getSetCookie().map((header) => Bun.Cookie.parse(header).toJSON()),
    ).toStrictEqual(
      cleared.map((name) => expect.objectContaining({ name, value: '', path: '/', maxAge: 0 })),
    );
  },
);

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

test.each([
  ['plain HTTP', {}],
  ['a TLS front', { 'x-forwarded-proto': 'https' }],
])('it accepts the session of a login over %s from its own page', async (_kind, headers) => {
  const ctx = await setupTest();
  const cookie = await ctx.signIn(headers);

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/imps/list', {
      method: 'POST',
      headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
  );

  const body: unknown = await response.json();

  expect({ status: response.status, body }).toStrictEqual({ status: 200, body: { json: [] } });
});

test.each([
  ['a link', {}],
  ['a same-site link', { 'sec-fetch-site': 'same-site' }],
])('it refuses %s that carries only the session', async (_kind, headers) => {
  const ctx = await setupTest();
  const cookie = await ctx.signIn();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/imps/list?data=%7B%22json%22%3A%7B%7D%7D', {
      headers: { ...headers, cookie },
    }),
  );

  expect(response.status).toBe(401);
});

test.each([
  ['from another origin', { origin: 'http://imp:20001' }],
  ['with no origin', {}],
])('it refuses a form post %s that carries only the session', async (_kind, headers) => {
  const ctx = await setupTest();
  const cookie = await ctx.signIn();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/imps/list?data=%7B%22json%22%3A%7B%7D%7D', {
      method: 'POST',
      headers: { ...headers, cookie },
      body: new FormData(),
    }),
  );

  expect(response.status).toBe(401);
});

test.each([
  ['from another origin', { origin: 'http://imp:20001' }],
  ['with no origin', {}],
])('it refuses a text/plain fetch %s that carries only the session', async (_kind, headers) => {
  const ctx = await setupTest();
  const cookie = await ctx.signIn();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/imps/list?data=%7B%22json%22%3A%7B%7D%7D', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'text/plain', cookie },
      body: '{"json":{}}',
    }),
  );

  expect(response.status).toBe(401);
});

test('it answers an API GET with 404 even with the token', async () => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request('http://imp:7070/rpc/imps/list?data=%7B%22json%22%3A%7B%7D%7D', {
      headers: { authorization: 'Bearer root-token' },
    }),
  );

  expect([response.status, await response.text()]).toStrictEqual([404, 'not found']);
});

test('it refuses an /exec socket that carries only the session', async () => {
  const ctx = await setupTest();
  const cookie = await ctx.signIn();

  const port = new URL(ctx.url).port;

  const outcome = await tryExecSocket(port, '', 'dev', {
    cookie,
    origin: `http://127.0.0.1:${port}`,
  });

  expect(outcome).toBe('rejected');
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

test.each([
  ['an https request', 'https://imp.example.com', {}],
  ['a TLS front that says so', 'http://imp:7070', { 'x-forwarded-proto': 'https' }],
])('#logout clears both cookies for %s', async (_kind, origin, headers) => {
  const ctx = await setupTest();

  const response = await ctx.sendToImpd(
    new Request(`${origin}/rpc/auth/logout`, {
      method: 'POST',
      headers: {
        ...headers,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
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
