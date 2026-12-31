import { expect, mock, onTestFinished, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readMcpAnswer } from '@impz/mcp/test-utils/read-mcp-answer';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createPartRoutes } from '../../api/create-part-routes';
import type { RequestFacts, RouteSocket } from '../../api/types';
import { readServiceToken } from '../../features/sign-in/test-utils/read-service-token';
import { seedOAuthGrant } from '../../features/sign-in/test-utils/seed-oauth-grant';
import { seedServiceFiles } from '../../features/sign-in/test-utils/seed-service-files';
import { seedTokenOAuthGrant } from '../../features/sign-in/test-utils/seed-token-oauth-grant';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { seedDeletedUser } from '../../test-utils/platform/seed-deleted-user';
import { buildStubMcpTransport } from '../../test-utils/surface/build-stub-mcp-transport';
import { createPublicHandler, startPublicListener } from './public-listener';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = randomUUID();

  const service = await seedServiceFiles(stack, 'http://127.0.0.1:7171/mcp', [
    { name: 'wringer-ro', scopes: ['read'], imps: ['wringer-*'] },
    { name: 'wringer-rw', scopes: ['exec'], imps: ['wringer-*'] },
    { name: 'unlisted', scopes: ['read'], imps: null },
    { name: 'constructor', scopes: ['read'], imps: null },
  ]);

  const requests: string[] = [];
  const signals: string[] = [];
  const closed: string[] = [];
  const publicPort = claimFreePorts(1).take();

  // impd keeps the wall clock, because the OAuth server checks its tokens against it.
  const harness = await startTestImpd(stack, {
    rootToken,
    guest: {
      exec: (run) => {
        const command = run.argv.at(-1) ?? '';

        requests.push(command);

        const exit = Promise.withResolvers<{ code: number; signal: number }>();

        run.onSignal((signal) => {
          signals.push(`${command}:${String(signal)}`);
          exit.resolve({ code: 0, signal });
        });

        run.closed.addEventListener('abort', () => {
          closed.push(command);
          exit.resolve({ code: 0, signal: 0 });
        });

        return exit.promise;
      },
    },
    env: {
      IMP_MCP_PUBLIC_URL: 'http://127.0.0.1:7171',
      IMP_MCP_PUBLIC_PORT: String(publicPort),
      IMP_MCP_SERVICE_TOKEN_FILE: service.files.tokenFile,
      IMP_MCP_SERVICE_CLIENTS_FILE: service.files.clientsFile,
    },
  });

  const publicMcp = harness.config.publicMcp;

  invariant(publicMcp);

  const server = harness.impd.oauth.server;

  invariant(server);

  const handle = createPublicHandler({
    config: publicMcp,
    oauth: harness.impd.oauth,
    mcp: harness.impd.api.publicMcp,
  });

  const send = (bearer: string, body: unknown, session: string | null) =>
    handle(
      new Request('http://127.0.0.1:7171/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${bearer}`,
          ...(session === null ? {} : { 'mcp-session-id': session }),
        },
        body: JSON.stringify(body),
      }),
      null,
    );

  const initialize = (bearer: string) =>
    send(
      bearer,
      {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      null,
    );

  const holdOrdinarySlots = async () => {
    const serve = createPublicHandler({
      config: publicMcp,
      oauth: harness.impd.oauth,
      mcp: buildStubMcpTransport(),
      routes: {
        ...harness.impd.api.routes,
        publicHttp: (request) =>
          Promise.resolve(new Response(request.body ?? new ReadableStream<Uint8Array>())),
      },
    });

    const post = (body?: RequestInit['body']) =>
      serve(
        new Request('http://127.0.0.1:7171/echo', { method: 'POST', body: body ?? null }),
        null,
      );

    const held = await Promise.all(Array.from({ length: 64 }, () => post()));

    stack.defer(async () => {
      await Promise.all(
        held.map(async (response) => {
          await response.body?.cancel();
        }),
      );
    });

    return post;
  };

  return Object.assign(harness, {
    holdOrdinarySlots,
    stack,
    initialize,
    send,
    requests,
    signals,
    closed,
    readServiceToken: (name: string) => readServiceToken(server, name, service.findSecret(name)),
    callTool: async (bearer: string, name: string, args: Record<string, unknown>) => {
      const opened = await initialize(bearer);

      await opened.text();

      const called = await send(
        bearer,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        opened.headers.get('mcp-session-id') ?? '',
      );

      const json = await readMcpAnswer(called);

      const item = z.object({ text: z.string() });
      const result = z.object({ result: z.object({ content: z.array(item) }) }).parse(json);

      return result.result.content[0]?.text;
    },
    rootToken,
    publicMcp,
    seed: {
      grant: (input: Parameters<typeof seedOAuthGrant>[1]) => seedOAuthGrant(server, input),
      tokenGrant: (input: Parameters<typeof seedTokenOAuthGrant>[2]) =>
        seedTokenOAuthGrant(server, harness.db, input),
    },
    handle,
  });
}

test.each([
  ['GET', '/.well-known/oauth-authorization-server', 200],
  ['GET', '/.well-known/oauth-protected-resource', 200],
  ['GET', '/.well-known/oauth-protected-resource/mcp', 200],
  ['GET', '/error', 400],
  ['GET', '/login', 400],
  ['GET', '/consent', 400],
  ['HEAD', '/.well-known/oauth-authorization-server', 404],
  ['HEAD', '/login', 404],
  ['POST', '/.well-known/oauth-authorization-server', 404],
  ['GET', '/.well-known/oauth-authorization-server/', 404],
  ['GET', '/login/', 404],
  ['PUT', '/login', 404],
  ['GET', '/oauth2/token', 404],
  ['GET', '/oauth2/revoke', 404],
  ['POST', '/oauth2/authorize', 404],
  ['GET', '/elsewhere', 404],
  ['GET', '/', 401],
])('it answers %s %s with %d', async (method, path, status) => {
  const ctx = await setupTest();

  const response = await ctx.handle(
    new Request(`http://127.0.0.1:7171${path}`, { method, headers: { host: '127.0.0.1:7171' } }),
    null,
  );

  expect(response.status).toBe(status);
});

test.each([
  ['/.well-known/oauth-protected-resource/mcp'],
  ['/.well-known/oauth-protected-resource'],
])('it serves the protected resource metadata at %s', async (path) => {
  const ctx = await setupTest();

  const response = await ctx.handle(
    new Request(`http://127.0.0.1:7171${path}`, { headers: { host: '127.0.0.1:7171' } }),
    null,
  );

  const json: unknown = await response.json();

  const body = z.record(z.string(), z.unknown()).parse(json);

  expect(response.status).toBe(200);

  expect(body).toMatchObject({
    resource: 'http://127.0.0.1:7171/mcp',
    authorization_servers: ['http://127.0.0.1:7171'],
    bearer_methods_supported: ['header'],
    resource_name: 'imp',
  });

  expect(
    Object.keys(body).filter((key) => key.startsWith('introspection_') || key.startsWith('dpop_')),
  ).toStrictEqual([]);
});

test('it serves the authorization server metadata, with public clients and service clients, and nothing on introspection or DPoP', async () => {
  const ctx = await setupTest();

  const response = await ctx.handle(
    new Request(`http://127.0.0.1:7171/.well-known/oauth-authorization-server`, {
      headers: { host: '127.0.0.1:7171' },
    }),
    null,
  );

  const json: unknown = await response.json();

  const body = z.record(z.string(), z.unknown()).parse(json);

  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');

  expect(body).toMatchObject({
    issuer: 'http://127.0.0.1:7171',
    authorization_endpoint: 'http://127.0.0.1:7171/oauth2/authorize',
    token_endpoint: 'http://127.0.0.1:7171/oauth2/token',
    code_challenge_methods_supported: expect.arrayContaining(['S256']),
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
    grant_types_supported: expect.arrayContaining(['client_credentials']),
    revocation_endpoint_auth_methods_supported: ['none'],
  });

  expect(
    Object.keys(body).filter((key) => key.startsWith('introspection_') || key.startsWith('dpop_')),
  ).toStrictEqual([]);
});

test.each([['/rpc/system/info'], ['/health'], ['/rpc/auth/login'], ['/exec'], ['/index.html']])(
  'it answers the private path %s with the same 404, even with the root token',
  async (path) => {
    const ctx = await setupTest();

    const response = await ctx.handle(
      new Request(`http://127.0.0.1:7171${path}`, {
        headers: { host: '127.0.0.1:7171', authorization: `Bearer ${ctx.rootToken}` },
      }),
      null,
    );

    expect({ status: response.status, body: await response.text() }).toStrictEqual({
      status: 404,
      body: 'not found',
    });
  },
);

test.each([['evil.example'], ['127.0.0.1:7070'], ['localhost:7171']])(
  'it answers the host %s, which the front did not route here, with a 403',
  async (host) => {
    const ctx = await setupTest();

    const response = await ctx.handle(
      new Request(`http://127.0.0.1:7171/.well-known/oauth-authorization-server`, {
        headers: { host },
      }),
      null,
    );

    expect(response.status).toBe(403);
  },
);

test.each([
  ['no credentials', {}],
  [
    'a peer and forwarded headers',
    { 'x-forwarded-for': '100.101.102.103', 'x-imp-peer': '100.101.102.103' },
  ],
  [
    'a client address and a session cookie',
    { 'cf-connecting-ip': '127.0.0.1', cookie: 'imp_session=anything' },
  ],
])('it refuses /mcp with %s, as it takes only an OAuth access token', async (_what, headers) => {
  const ctx = await setupTest();

  const response = await ctx.handle(
    new Request('http://127.0.0.1:7171/mcp', {
      method: 'POST',
      headers: { host: '127.0.0.1:7171', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    }),
    null,
  );

  expect({
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
  }).toStrictEqual({
    status: 401,
    challenge:
      'Bearer resource_metadata="http://127.0.0.1:7171/.well-known/oauth-protected-resource/mcp"',
  });
});

test.each([['impat_guess.wrong'], [`impat_${'x'.repeat(43)}`]])(
  'it refuses /mcp with the access token %s, which it never issued',
  async (token) => {
    const ctx = await setupTest();

    const response = await ctx.handle(
      new Request('http://127.0.0.1:7171/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
      }),
      null,
    );

    expect({
      status: response.status,
      challenge: response.headers.get('www-authenticate'),
    }).toStrictEqual({
      status: 401,
      challenge:
        'Bearer error="invalid_token", resource_metadata="http://127.0.0.1:7171/.well-known/oauth-protected-resource/mcp"',
    });
  },
);

test('it refuses /mcp with the root token, as it takes only an OAuth access token', async () => {
  const ctx = await setupTest();

  const response = await ctx.handle(
    new Request('http://127.0.0.1:7171/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        authorization: `Bearer ${ctx.rootToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    }),
    null,
  );

  expect({
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
  }).toStrictEqual({
    status: 401,
    challenge:
      'Bearer error="invalid_token", resource_metadata="http://127.0.0.1:7171/.well-known/oauth-protected-resource/mcp"',
  });
});

test('it refuses /mcp with a named imp token', async () => {
  const ctx = await setupTest();

  const named = await ctx.impd.tokens.create(
    { name: 'named', scope: 'manage', imps: null },
    buildMockPrincipal(),
  );

  const response = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        authorization: `Bearer ${named.secret}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    }),
    null,
  );

  expect({
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
  }).toStrictEqual({
    status: 401,
    challenge:
      'Bearer error="invalid_token", resource_metadata="http://127.0.0.1:7171/.well-known/oauth-protected-resource/mcp"',
  });
});

test('it lists an exec grant’s tools over /mcp, without the manage ones', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const listing = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    null,
  );

  const json = await readMcpAnswer(listing);

  const ToolSchema = z.object({ name: z.string() });
  const listed = z.object({ result: z.object({ tools: z.array(ToolSchema) }) }).parse(json);

  expect(listed.result.tools.map((tool) => tool.name)).toContain('imp_exec');
  expect(listed.result.tools.map((tool) => tool.name)).not.toContain('imp_create');
});

test('it ends a grant’s running command when the grant is revoked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });
  const opened = await ctx.initialize(tokens.accessToken);

  await opened.text();

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null && session !== '');

  const call = ctx.send(
    tokens.accessToken,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
    },
    session,
  );

  await waitFor(() => {
    expect(ctx.requests).toStrictEqual(['sleepy']);
  });

  const [listed] = await ctx.client.auth.grant.list();

  invariant(listed);

  await ctx.client.auth.grant.remove({ id: listed.id });

  const response = await call;
  const text = await response.text();

  const after = await ctx.send(
    tokens.accessToken,
    { jsonrpc: '2.0', id: 9, method: 'ping' },
    session,
  );

  await waitFor(() => {
    expect(ctx.closed).toStrictEqual(['sleepy']);
  });

  expect({ text, status: after.status }).toStrictEqual({ text: '', status: 401 });
});

test('it refuses a revoked grant’s idle session', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });
  const opened = await ctx.initialize(tokens.accessToken);

  await opened.text();

  const session = opened.headers.get('mcp-session-id');

  const [grant] = await ctx.client.auth.grant.list();

  invariant(session !== null && session !== '' && grant !== undefined);

  await ctx.client.auth.grant.remove({ id: grant.id });

  const after = await ctx.send(
    tokens.accessToken,
    { jsonrpc: '2.0', id: 9, method: 'ping' },
    session,
  );

  expect(after.status).toBe(401);
});

test.each([['Bearer'], ['bearer']])(
  'it ends an open tool call stream once another process revokes its grant, with the scheme %s',
  async (scheme) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'box' });

    const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

    const handle = createPublicHandler({
      config: ctx.publicMcp,
      oauth: ctx.impd.oauth,
      mcp: ctx.impd.api.publicMcp,
      reverifyMs: 20,
    });

    const headers = {
      host: '127.0.0.1:7171',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `${scheme} ${tokens.accessToken}`,
    };

    const opened = await handle(
      new Request('http://127.0.0.1:7171/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      }),
      null,
    );

    await opened.text();

    const call = await handle(
      new Request('http://127.0.0.1:7171/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': opened.headers.get('mcp-session-id') ?? '' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
        }),
      }),
      null,
    );

    await waitFor(() => {
      expect(ctx.requests).toHaveLength(1);
    });

    // A revoke in another process deletes the row and fires no onGrantRevoked here.
    await seedDeletedUser(ctx, tokens.grantID);

    const text = await call.text();

    expect(text).not.toInclude('"result"');
  },
);

test('it refuses a write whose grant ended while the call waited for the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box' });
  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(imp.id, () => held.promise);
  const waiting = toSettledResult(ctx.callTool(tokens.accessToken, 'imp_sleep', { imp: 'box' }));

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await ctx.client.auth.grant.remove({ id: tokens.grantID });

  held.resolve();

  await holding;
  await waiting;

  await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 100, null);

    expect(
      calls.filter((call) => call.actor === 'oauth').map((call) => [call.procedure, call.outcome]),
    ).toStrictEqual([['imps.sleep', 'UNAUTHORIZED']]);
  });

  const current = await ctx.client.imps.get({ name: 'box' });

  expect(current.state).toBe('running');
});

test("it refuses a waiting write whose grant's row goes with no callback", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box' });
  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(imp.id, () => held.promise);
  const waiting = ctx.callTool(tokens.accessToken, 'imp_sleep', { imp: 'box' });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(imp.id)).toBe(2);
  });

  // the row goes as another process deletes it: the library reports nothing to this impd
  await seedDeletedUser(ctx, tokens.grantID);

  held.resolve();

  await holding;

  const answer = await waiting;
  const current = await ctx.client.imps.get({ name: 'box' });

  expect({ answer, state: current.state }).toStrictEqual({
    answer: expect.toStartWith('UNAUTHORIZED:'),
    state: 'running',
  });
});

test('it ends the grant a removed token approved, and its running command', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const made = await ctx.impd.tokens.create(
    { name: 'laptop', scope: 'manage', imps: null },
    buildMockPrincipal(),
  );

  const approver = ctx.impd.tokens.authenticate(made.secret);
  const tokenID = approver?.credentialId ?? null;

  invariant(tokenID !== null);

  const tokens = await ctx.seed.tokenGrant({
    scope: 'exec',
    imps: null,
    tokenID,
  });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const call = (async () => {
    const response = await ctx.handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.accessToken}`,
          'mcp-session-id': mcpSession,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
        }),
      }),
      null,
    );

    return response.text();
  })();

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(1);
  });

  await ctx.impd.tokens.remove('laptop');

  const after = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    }),
    null,
  );

  const text = await call;

  await waitFor(() => {
    expect(ctx.closed).toStrictEqual(['sleepy']);
  });

  expect(after.status).toBe(401);
  expect(text).toBe('');
});

test('it ends the running command of a grant an imp token approved once only that token is revoked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const made = await ctx.impd.tokens.create(
    { name: 'laptop', scope: 'manage', imps: null },
    buildMockPrincipal(),
  );

  const approver = ctx.impd.tokens.authenticate(made.secret);
  const tokenID = approver?.credentialId ?? null;

  invariant(tokenID !== null);

  const tokens = await ctx.seed.tokenGrant({
    scope: 'exec',
    imps: null,
    tokenID,
  });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const call = (async () => {
    const response = await ctx.handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.accessToken}`,
          'mcp-session-id': mcpSession,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
        }),
      }),
      null,
    );

    return response.text();
  })();

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(1);
  });

  ctx.impd.revocations.revoke(tokenID);

  const text = await call;

  await waitFor(() => {
    expect(ctx.closed).toStrictEqual(['sleepy']);
  });

  expect(text).not.toInclude('"result"');
});

test('it lists only the read tools to a read grant', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.seed.grant({ scope: 'read', imps: ['*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const listing = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    null,
  );

  const json = await readMcpAnswer(listing);

  const ToolSchema = z.object({ name: z.string() });
  const listed = z.object({ result: z.object({ tools: z.array(ToolSchema) }) }).parse(json);

  expect(listed.result.tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_inspect',
    'imp_list_images',
    'operation_wait',
    'imp_list_checkpoints',
  ]);
});

test('it names only the read tools in the instructions it gives a read grant', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.seed.grant({ scope: 'read', imps: ['home-*'] });

  const opened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  const json = await readMcpAnswer(opened);

  const initialized = z.object({ result: z.object({ instructions: z.string() }) }).parse(json);

  expect(initialized.result.instructions).toBe(
    'You can use imps matching home-*. Imps are persistent Linux computers that sleep when idle and wake on use. You can inspect computers, images and checkpoints.',
  );
});

test.each([
  ['read', undefined, 'dev-a', 'FORBIDDEN'],
  ['exec', ['dev-*'], 'box', 'NOT_FOUND'],
] as const)(
  'it refuses an exec by a %s grant with patterns %p on %s, with %s, and audits only the refusal',
  async (scope, imps, name, outcome) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'box' });
    await createReadyImp(ctx.client, { name: 'dev-a' });

    const tokens = await ctx.seed.grant({ scope, imps: imps ?? ['*'] });

    const mcpOpened = await ctx.handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.accessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      }),
      null,
    );

    await mcpOpened.text();

    const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

    const called = await ctx.handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.accessToken}`,
          'mcp-session-id': mcpSession,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'imp_exec', arguments: { imp: name, command: 'echo hi' } },
        }),
      }),
      null,
    );

    const text = await called.text();

    const data = text.split('\n').find((line) => line.startsWith('data: '));

    invariant(data !== undefined);

    const json: unknown = JSON.parse(data.slice('data: '.length));
    const item = z.object({ text: z.string() });
    const result = z.object({ result: z.object({ content: z.array(item) }) }).parse(json);

    const calls = await listApiCalls(ctx.db, null, 100, null);

    expect(result.result.content[0]?.text).toStartWith(`${outcome}:`);
    expect(ctx.requests).toStrictEqual([]);

    expect(
      calls.filter((call) => call.actor === 'oauth').map((call) => [call.procedure, call.outcome]),
    ).toStrictEqual([['exec.ticket', outcome]]);
  },
);

test('it audits a grant’s change under its client and grant id', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['dev-*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const slept = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_sleep', arguments: { imp: 'dev-a' } },
      }),
    }),
    null,
  );

  await slept.text();

  const [listed] = await ctx.impd.oauth.admin.grants.list();
  const calls = await listApiCalls(ctx.db, null, 100, null);

  invariant(listed);

  expect(
    calls.filter((call) => call.actor === 'oauth').map((call) => [call.procedure, call.actorName]),
  ).toStrictEqual([['imps.sleep', `${listed.clientName}/${listed.grantID}`]]);
});

test('it audits a grant’s change refused past its patterns as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['dev-*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  const slept = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_sleep', arguments: { imp: 'box' } },
      }),
    }),
    null,
  );

  const text = await slept.text();
  const calls = await listApiCalls(ctx.db, null, 100, null);
  const [listed] = await ctx.impd.oauth.admin.grants.list();

  invariant(listed);

  expect(text).toInclude('NOT_FOUND:');

  expect(
    calls
      .filter((call) => call.actor === 'oauth')
      .map((call) => [call.procedure, call.actorName, call.outcome]),
  ).toStrictEqual([['imps.sleep', `${listed.clientName}/${listed.grantID}`, 'NOT_FOUND']]);
});

test('it serves the route on its own port, for its own host only', async () => {
  const ctx = await setupTest();

  const listener = startPublicListener({
    config: { ...ctx.publicMcp, port: 0 },
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
  });

  ctx.stack.defer(() => listener.stop());

  const url = `http://127.0.0.1:${String(listener.port)}/.well-known/oauth-authorization-server`;

  const [found, elsewhere] = await Promise.all([
    fetch(url, { headers: { host: '127.0.0.1:7171' } }),
    fetch(url),
  ]);

  expect(found.status).toBe(200);
  expect(elsewhere.status).toBe(403);
});

test('it closes the MCP transport when the listener stops', async () => {
  const ctx = await setupTest();

  const transport = buildStubMcpTransport();

  const listener = startPublicListener({
    config: { ...ctx.publicMcp, port: 0 },
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  ctx.stack.defer(() => listener.stop());

  await listener.stop();

  expect(transport.closes).toBe(1);
});

test('it logs where the listener serves the route', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const listener = startPublicListener({
    config: { ...ctx.publicMcp, port: 0 },
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
  });

  ctx.stack.defer(() => listener.stop());

  expect(logs).toStrictEqual([`INFO impd.public public mcp on :0 for ${ctx.publicMcp.origin}`]);
});

test('it answers a request that throws with a bare 500, and logs the reason', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const logs = captureImpdLogs();

  const listener = startPublicListener({
    config: { ...ctx.publicMcp, port: 0 },
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport({ failure: new Error('the transport broke') }),
  });

  ctx.stack.defer(() => listener.stop());

  const response = await fetch(`http://127.0.0.1:${String(listener.port)}/mcp`, {
    method: 'POST',
    headers: { host: '127.0.0.1:7171', authorization: bearer },
  });

  const body = await response.text();

  expect(response.status).toBe(500);
  expect(body).toBe('internal error');
  expect(logs).toContain('WARNING impd.public public mcp: the transport broke');
});

test('it lifts the idle timeout from a tool call on /mcp', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const timeout = mock((): void => {});

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
  });

  const request = new Request('http://127.0.0.1:7171/mcp', {
    method: 'POST',
    headers: { host: '127.0.0.1:7171', authorization: bearer },
  });

  const response = await handle(request, { timeout, requestIP: () => null });

  await response.body?.cancel();

  expect(timeout).toHaveBeenCalledExactlyOnceWith(request, 0);
});

test('it keeps the idle timeout on a sign-in page', async () => {
  const ctx = await setupTest();

  const timeout = mock((): void => {});

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
  });

  await handle(
    new Request('http://127.0.0.1:7171/login', { headers: { host: '127.0.0.1:7171' } }),
    { timeout, requestIP: () => null },
  );

  expect(timeout).not.toHaveBeenCalled();
});

test('it takes 64 open tool calls at once', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
  });

  const statuses = await Promise.all(
    Array.from({ length: 64 }, async () => {
      const response = await handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: { host: '127.0.0.1:7171', authorization: bearer },
        }),
        null,
      );

      await response.body?.cancel();

      return response.status;
    }),
  );

  expect(statuses).toStrictEqual(Array.from({ length: 64 }, () => 200));
});

test('it keeps a tool call’s slot until the tool ends, though its client goes', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const transport = buildStubMcpTransport();

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  await Promise.all(
    Array.from({ length: 64 }, async () => {
      const response = await handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: { host: '127.0.0.1:7171', authorization: bearer },
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  const refused = await handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: { host: '127.0.0.1:7171', authorization: bearer },
    }),
    null,
  );

  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
});

test('it frees a tool call’s slot once the tool ends', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const transport = buildStubMcpTransport();

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  await Promise.all(
    Array.from({ length: 64 }, async () => {
      const response = await handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: { host: '127.0.0.1:7171', authorization: bearer },
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  const refused = await handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: { host: '127.0.0.1:7171', authorization: bearer },
    }),
    null,
  );

  const [first] = transport.calls;

  invariant(first);

  first.end();

  const next = await waitFor(async () => {
    const response = await handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: { host: '127.0.0.1:7171', authorization: bearer },
      }),
      null,
    );

    expect(response.status).toBe(200);

    return response;
  });

  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect(next.status).toBe(200);
});

test('it reads at most 16 bodies at once for requests past every slot', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const transport = buildStubMcpTransport();

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  await Promise.all(
    Array.from({ length: 64 }, async () => {
      const response = await handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: { host: '127.0.0.1:7171', authorization: bearer },
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  const reads = Array.from({ length: 33 }, () => false);
  const outcomes: (number | 'waiting')[] = Array.from({ length: 33 }, () => 'waiting');

  for (const [index] of reads.entries()) {
    const body = new ReadableStream<Uint8Array>(
      {
        pull: () => {
          reads[index] = true;

          return new Promise<void>(() => {});
        },
      },
      { highWaterMark: 0 },
    );

    const request = new Request('http://127.0.0.1:7171/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        authorization: bearer,
        'content-type': 'application/json',
      },
      body,
    });

    ignoreRejection(
      (async () => {
        const response = await handle(request, null);

        outcomes[index] = response.status;
      })(),
      'the test waits for the status that each request records',
    );
  }

  await waitFor(() => {
    expect(reads.slice(0, 16)).toSatisfyAll((read: boolean) => read);
    expect(outcomes.slice(16)).toSatisfyAll((outcome: number | 'waiting') => outcome === 503);
  });

  expect(outcomes.slice(0, 16)).toStrictEqual(Array.from({ length: 16 }, () => 'waiting'));
  expect(reads.slice(16)).toStrictEqual(Array.from({ length: 17 }, () => false));
});

test('it lets a cancel through with every slot held, which stops its tool and frees a slot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  await Promise.all(
    Array.from({ length: 64 }, async (_, offset) => {
      const response = await ctx.handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:7171',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${tokens.accessToken}`,
            'mcp-session-id': mcpSession,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: offset + 1,
            method: 'tools/call',
            params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
          }),
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(64);
  });

  const refused = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }).padEnd(4096),
    }),
    null,
  );

  const cancelled = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    }),
    null,
  );

  await waitFor(() => {
    expect(ctx.signals).toContain('sleepy:15');
  });

  const next = await waitFor(async () => {
    const response = await ctx.handle(
      new Request(`http://127.0.0.1:7171/mcp`, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokens.accessToken}`,
          'mcp-session-id': mcpSession,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping' }),
      }),
      null,
    );

    await response.text();

    expect(response.status).toBe(200);

    return response;
  });

  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect(cancelled.status).toBe(202);
  expect(next.status).toBe(200);
});

test('it refuses a body of 4096 bytes with every ordinary slot held', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const bearer = `Bearer ${grant.accessToken}`;
  const transport = buildStubMcpTransport();

  const handle = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  await Promise.all(
    Array.from({ length: 64 }, async () => {
      const response = await handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: { host: '127.0.0.1:7171', authorization: bearer },
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  const refused = await handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }).padEnd(4096),
    }),
    null,
  );

  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
});

test('it refuses a signed-in notification too large for the allowance with every slot held', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  await Promise.all(
    Array.from({ length: 64 }, async (_, offset) => {
      const response = await ctx.handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:7171',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${tokens.accessToken}`,
            'mcp-session-id': mcpSession,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: offset + 1,
            method: 'tools/call',
            params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
          }),
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(64);
  });

  const reason = 'x'.repeat(20 * 1024);

  const large = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 2, reason },
      }),
    }),
    null,
  );

  expect(large.status).toBe(503);
  expect(ctx.signals).toStrictEqual([]);
});

test('it ends a signed-in session with its DELETE with every slot held', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const tokens = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const mcpOpened = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:7171',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }),
    null,
  );

  await mcpOpened.text();

  const mcpSession = mcpOpened.headers.get('mcp-session-id') ?? '';

  await Promise.all(
    Array.from({ length: 64 }, async (_, offset) => {
      const response = await ctx.handle(
        new Request(`http://127.0.0.1:7171/mcp`, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:7171',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${tokens.accessToken}`,
            'mcp-session-id': mcpSession,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: offset + 1,
            method: 'tools/call',
            params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
          }),
        }),
        null,
      );

      await response.body?.cancel();
    }),
  );

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(64);
  });

  const ended = await ctx.handle(
    new Request(`http://127.0.0.1:7171/mcp`, {
      method: 'DELETE',
      headers: {
        host: '127.0.0.1:7171',
        authorization: `Bearer ${tokens.accessToken}`,
        'mcp-session-id': mcpSession,
      },
    }),
    null,
  );

  expect(ended.status).toBe(204);
});

test('it lists only the imps that the entry of a service client names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'wringer-a' });
  await createReadyImp(ctx.client, { name: 'dev-1' });

  const token = await ctx.readServiceToken('wringer-ro');

  invariant(token.accessToken !== null);

  const text = await ctx.callTool(token.accessToken, 'imp_list', {});

  expect(text).toInclude('wringer-a');
  expect(text).not.toInclude('dev-1');
});

test.each([['unlisted'], ['constructor']])(
  'it refuses /mcp to the service client %s, which has a digest and no entry in the clients file',
  async (client) => {
    const ctx = await setupTest();
    const token = await ctx.readServiceToken(client);

    invariant(token.accessToken !== null);

    const response = await ctx.initialize(token.accessToken);

    expect(response.status).toBe(401);
  },
);

test.each([
  ['wringer-rw', 'dev-1', 'a client limited to wringer-*, on dev-1', 'NOT_FOUND:'],
  ['wringer-ro', 'wringer-a', 'a client with only the read scope, on wringer-a', 'FORBIDDEN:'],
])('it refuses imp_exec to %s on %s, as %s', async (client, imp, _label, code) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: imp });

  const token = await ctx.readServiceToken(client);

  invariant(token.accessToken !== null);

  const text = await ctx.callTool(token.accessToken, 'imp_exec', { imp, command: 'echo hi' });

  expect(text).toStartWith(code);
});

test('it holds all 16 short calls after their client leaves, then releases one when its work ends', async () => {
  const ctx = await setupTest();
  const grant = await ctx.seed.grant({ scope: 'exec', imps: ['*'] });

  const transport = buildStubMcpTransport();

  const serve = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: transport,
  });

  const post = () =>
    serve(
      new Request('http://127.0.0.1:7171/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7171',
          authorization: `Bearer ${grant.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }).padEnd(4095),
      }),
      null,
    );

  const occupied = await Promise.all(
    Array.from({ length: 80 }, async () => {
      const reply = await post();

      await reply.body?.cancel();

      return reply.status;
    }),
  );

  const refused = await post();

  const [pending] = transport.calls.slice(64);

  invariant(pending);

  pending.end();

  const admitted = await waitFor(async () => {
    const response = await post();

    expect(response.status).toBe(200);

    return response;
  });

  await admitted.body?.cancel();

  expect(occupied).toStrictEqual(Array.from({ length: 80 }, () => 200));
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect(transport.calls).toHaveLength(81);
});

test('it serves the declared WebSocket on the public listener with public request facts', async () => {
  const ctx = await setupTest();

  const seen: RequestFacts[] = [];

  const accept = async (socket: RouteSocket, _request: Request, from: RequestFacts) => {
    seen.push(from);

    for await (const frame of socket.messages) {
      await socket.send(frame);
    }
  };

  const routes = createPartRoutes(
    [
      {
        name: 'flights',
        routes: [{ path: '/flight', on: ['public'], answersWithin: { hours: 1 }, accept }],
      },
    ],
    {
      readCaller: () => Promise.resolve(null),
      sendRpc: () => Promise.resolve(new Response()),
      readPeer: () => 'forwarded',
    },
  );

  const listener = startPublicListener({
    config: { ...ctx.publicMcp, port: 0 },
    oauth: ctx.impd.oauth,
    mcp: buildStubMcpTransport(),
    routes,
  });

  ctx.stack.defer(() => listener.stop());

  const reply = Promise.withResolvers<unknown>();

  const socket = new WebSocket(`ws://127.0.0.1:${String(listener.port)}/flight`);

  ctx.stack.defer(() => {
    socket.close();
  });

  socket.addEventListener('message', (event) => {
    reply.resolve(event.data);
  });

  socket.addEventListener('error', () => {
    reply.reject(new Error('upgrade failed'));
  });

  socket.addEventListener('open', () => {
    socket.send('12');
  });

  await expect(reply.promise).resolves.toBe('12');

  expect(seen).toMatchObject([
    { listener: 'public', takesCookies: false, sessionCookies: [], inProcess: null },
  ]);

  expect(seen[0]?.peerAddress).not.toBe('forwarded');
});

test('it leaves another part’s event stream out of MCP verification', async () => {
  const ctx = await setupTest();

  const stream = new ReadableStream<Uint8Array>({});

  const respond = () =>
    Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));

  const routes = createPartRoutes(
    [
      {
        name: 'departures',
        routes: [
          { path: '/schedule', on: ['public'], answersWithin: { hours: 1 }, handle: respond },
        ],
      },
    ],
    {
      readCaller: () => Promise.resolve(null),
      sendRpc: () => Promise.resolve(new Response()),
      readPeer: () => null,
    },
  );

  const readCallEnd = mock(() => null);

  const serve = createPublicHandler({
    config: ctx.publicMcp,
    oauth: ctx.impd.oauth,
    mcp: { ...buildStubMcpTransport(), readCallEnd },
    routes,
  });

  const response = await serve(
    new Request('http://127.0.0.1:7171/schedule', {
      headers: { authorization: 'Bearer schedule-reader' },
    }),
    null,
  );

  await response.body?.cancel();

  expect(response.status).toBe(200);
  expect(readCallEnd).not.toHaveBeenCalled();
});

test('it refuses a missing body when every ordinary slot is held', async () => {
  const ctx = await setupTest();
  const post = await ctx.holdOrdinarySlots();
  const empty = await post();

  expect(empty.status).toBe(503);
});

test('it replays 4095 bytes intact even when they are invalid UTF-8', async () => {
  const ctx = await setupTest();
  const post = await ctx.holdOrdinarySlots();

  const bytes = new Uint8Array(4095).fill(255);

  const reply = await post(bytes);

  expect(reply.status).toBe(200);

  const replayed = await reply.bytes();

  expect(replayed).toStrictEqual(bytes);
});

test('it cancels a read at 4096 bytes across multibyte chunks', async () => {
  const ctx = await setupTest();
  const post = await ctx.holdOrdinarySlots();

  const cancel = mock(() => {});

  const large = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('é'.repeat(2047)));
      controller.enqueue(new TextEncoder().encode('é'));
    },
    cancel,
  });

  const refused = await post(large);

  expect(refused.status).toBe(503);
  expect(cancel).toHaveBeenCalledOnce();
});
