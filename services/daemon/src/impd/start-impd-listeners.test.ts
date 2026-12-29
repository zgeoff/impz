import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPkceChallenge,
  openRouteMcp,
  runBrowserSignIn,
  sendForm,
  sendMcp,
} from '@impz/e2e-harness/run-sign-in';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthTokens,
} from '@modelcontextprotocol/client';
import { buildStubAuthenticator, parsePasskeyPage } from '@zgeoff/mcp-auth/testing';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readImpByName } from '../platform/db/list-imps';
import { seedOAuthGrant } from '../test-utils/identity/seed-oauth-grant';
import { createMockCertificate } from '../test-utils/network/create-mock-certificate';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { buildStubExecGuest } from '../test-utils/vm/build-stub-exec-guest';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubExecAgent } from '../test-utils/vm/start-stub-exec-agent';
import { prepareImpdProxy } from './start-impd-listeners';

async function setupTest(
  options: { env?: Readonly<Record<string, string>>; dataDir?: string } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = randomUUID();
  const publicPort = claimFreePorts(1).take();

  const harness = await startTestImpd(stack, {
    rootToken,
    ...(options.dataDir !== undefined && { dataDir: options.dataDir }),
    env: {
      IMP_MCP_PUBLIC_URL: 'http://127.0.0.1:7171',
      IMP_MCP_PUBLIC_PORT: String(publicPort),
      ...options.env,
    },
  });

  return Object.assign(harness, {
    stack,
    rootToken,
    publicURL: `http://127.0.0.1:${String(publicPort)}`,
  });
}

test.each([
  ['GET', '/.well-known/oauth-authorization-server', 200],
  ['GET', '/.well-known/oauth-protected-resource', 200],
  ['GET', '/.well-known/oauth-protected-resource/mcp', 200],
  ['POST', '/mcp', 401],
  ['GET', '/oauth2/authorize', 302],
  ['POST', '/oauth2/token', 400],
  ['POST', '/oauth2/revoke', 400],
  ['GET', '/login', 400],
  ['GET', '/consent', 400],
  ['GET', '/error', 400],
])('it answers %s %s on the public port impd opens with %d', async (method, path, status) => {
  const ctx = await setupTest();

  const response = await fetch(`${ctx.publicURL}${path}`, {
    method,
    headers: { host: '127.0.0.1:7171' },
    redirect: 'manual',
  });

  expect(response.status).toBe(status);
});

test.each([
  ['the rpc route', 'POST', '/rpc/imps/list', '127.0.0.1:7171'],
  ['the rpc route', 'GET', '/rpc/system/info', '127.0.0.1:7171'],
  ['the health check', 'GET', '/health', '127.0.0.1:7171'],
  ['the dashboard', 'GET', '/ui/', '127.0.0.1:7171'],
  ['the exec socket', 'GET', '/exec', '127.0.0.1:7171'],
  ['the tunnel socket', 'GET', '/tunnel', '127.0.0.1:7171'],
  ['the build context upload', 'POST', '/images/build-context?name=web', '127.0.0.1:7171'],
  ['a move step', 'POST', '/move/prepare', '127.0.0.1:7171'],
])(
  'it answers %s (%s %s for host %s) on the public port with the same 404, even with the root token',
  async (_route, method, path, host) => {
    const ctx = await setupTest();

    const response = await fetch(`${ctx.publicURL}${path}`, {
      method,
      headers: {
        host,
        authorization: `Bearer ${ctx.rootToken}`,
        connection: 'upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });

    expect({ status: response.status, body: await response.text() }).toStrictEqual({
      status: 404,
      body: 'not found',
    });
  },
);

test.each([['/'], ['/mcp']])(
  'it refuses an imp’s wake route (GET %s for host dev.imp.example) on the public port, even with the root token',
  async (path) => {
    const ctx = await setupTest();

    const response = await fetch(`${ctx.publicURL}${path}`, {
      headers: {
        host: 'dev.imp.example',
        authorization: `Bearer ${ctx.rootToken}`,
        connection: 'upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });

    expect(response.status).toBe(403);
  },
);

test('it opens no public port without IMP_MCP_PUBLIC_URL', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const publicPort = claimFreePorts(1).take();

  const harness = await startTestImpd(stack, {
    rootToken: randomUUID(),
    env: { IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  await expect(
    fetch(`http://127.0.0.1:${String(publicPort)}/.well-known/oauth-authorization-server`),
  ).rejects.toMatchObject({ code: 'ECONNREFUSED' });

  expect(harness.impd.publicMcp).toBeNull();
});

test('it logs the port of the API and its data dir, and the port of the broker, when it starts', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const lines = captureImpdLogs();

  const harness = await startTestImpd(stack);

  expect(lines).toContain(
    `INFO impd.api api on :${String(harness.config.apiPort)}, data in ${harness.dataDir}`,
  );

  expect(lines).toContain(
    `INFO impd.broker credential broker on :${String(harness.config.brokerPort)} of every imp's gateway`,
  );
});

test('it stops the API listener again without a failure when impd stops twice', async () => {
  const ctx = await setupTest();

  await ctx.impd.stop({ sleepImps: false });

  const steps = await ctx.impd.stop({ sleepImps: false });

  expect(steps).toContainEqual({ step: 'api', outcome: 'stopped' });
});

test('it sends an MCP SDK client with no token to sign in, and a grant’s token calls a tool', async () => {
  const ctx = await setupTest();

  const origin = 'http://127.0.0.1:7171';
  const server = ctx.impd.oauth.server;

  invariant(server);

  const grant = await seedOAuthGrant(server, { scope: 'read', imps: ['*'] });

  const sendThroughFront = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const target = new URL(url);
    const headers = new Headers(init?.headers);

    headers.set('host', target.host);

    return fetch(`${ctx.publicURL}${target.pathname}${target.search}`, {
      ...init,
      headers,
      redirect: 'manual',
    });
  };

  const buildProvider = (tokens: OAuthTokens | undefined) => {
    const saved: { discovery?: OAuthDiscoveryState; authorizationURL: URL | null } = {
      authorizationURL: null,
    };

    const provider: OAuthClientProvider = {
      redirectUrl: 'https://client.example/callback',
      clientMetadata: {
        client_name: 'conn',
        redirect_uris: ['https://client.example/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      clientInformation: () => ({ client_id: grant.clientID }),
      tokens: () => tokens,
      saveTokens: () => {},
      redirectToAuthorization: (url) => {
        saved.authorizationURL = url;
      },
      saveCodeVerifier: () => {},
      codeVerifier: () => '',
      saveDiscoveryState: (state) => {
        saved.discovery = state;
      },
      discoveryState: () => saved.discovery,
    };

    return { provider, saved };
  };

  const unsigned = buildProvider(undefined);

  const unsignedTransport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    authProvider: unsigned.provider,
    fetch: sendThroughFront,
  });

  await expect(
    new Client({ name: 'test', version: '1.0.0' }).connect(unsignedTransport),
  ).rejects.toBeInstanceOf(UnauthorizedError);

  const signed = buildProvider({
    access_token: grant.accessToken,
    refresh_token: grant.refreshToken,
    token_type: 'Bearer',
  });

  const client = new Client({ name: 'test', version: '1.0.0' });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      authProvider: signed.provider,
      fetch: sendThroughFront,
    }),
  );

  ctx.stack.defer(() => client.close());

  const called = await client.callTool({ name: 'imp_list', arguments: {} });

  expect(unsigned.saved.authorizationURL?.href).toStartWith(`${origin}/oauth2/authorize?`);
  expect(called).toMatchObject({ isError: false });
});

test('it opens ingress and resolves a label before starting the main wake proxy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const web = await createReadyImp(ctx.client, { name: 'web' });

  const ingress = prepareImpdProxy(
    ctx.config,
    { db: ctx.db, peers: ctx.impd.peers, proxyPorts: { proxy: 0, slot: () => 0 } },
    (target, options) => ctx.impd.imps.openGuest(target, options),
  );

  const handle = ingress.proxy.listen({
    port: 0,
    hostname: '127.0.0.1',
    route: () => ({ kind: 'none', hint: 'synthetic ingress' }),
  });

  onTestFinished(() => handle.close('now'));

  const found = await ingress.proxy.findLabel('web', 'tailnet');
  const response = await fetch(`http://127.0.0.1:${String(handle.port)}/`);

  expect({ id: found?.imp.id, status: response.status }).toStrictEqual({
    id: web.id,
    status: 404,
  });
});

test.each([
  { label: 'dash', ports: {}, holder: 'the imp dash' },
  { label: 'api--dash', ports: { api: 8080 }, holder: 'service api of imp dash' },
])('it refuses to start when $holder has the API label', async (row) => {
  const stack = new AsyncDisposableStack();

  const startup: string[] = [];

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    boundaries: {
      onStartupStep: (step) => {
        startup.push(step);
      },
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'dash', servicePorts: row.ports });

  startup.length = 0;

  await expect(
    ctx.restartImpd(undefined, {
      env: {
        IMP_DOMAIN: 'imp.test',
        IMP_API_HOST: `${row.label}.imp.test`,
        IMP_DNS_PROVIDER: 'challtestsrv',
        IMP_DNS_API_URL: 'http://127.0.0.1:1',
        IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
        IMP_E2E: '1',
      },
    }),
  ).rejects.toThrow(`IMP_API_HOST ${row.label}.imp.test is the hostname of ${row.holder}`);

  expect(startup.at(-1)).toBe('afterImps');
});

test.each([
  { label: 'web--shop', ports: {} },
  { label: 'api--web--shop', ports: { api: 8080 } },
])('it refuses to change project when the result holds the API label $label', async (row) => {
  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.test',
      IMP_API_HOST: `${row.label}.imp.test`,
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_E2E: '1',
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'web', servicePorts: row.ports });

  await expect(ctx.client.imps.update({ name: 'web', project: 'shop' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining(`${row.label}.imp.test serves impd's API`),
  });
});

test.each([
  { label: 'copy', ports: {} },
  { label: 'api--copy', ports: { api: 8080 } },
])('it refuses a fork whose copy holds the API label $label', async (row) => {
  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.test',
      IMP_API_HOST: `${row.label}.imp.test`,
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_E2E: '1',
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.impd.imps.createImp({ name: 'web', servicePorts: row.ports });

  await expect(ctx.client.imps.fork({ name: 'copy', source: 'web' })).rejects.toMatchObject({
    message: expect.stringContaining('API'),
  });
});

test('it refuses to publish a service under the API label', async () => {
  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.test',
      IMP_API_HOST: 'api--web.imp.test',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_E2E: '1',
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  await expect(
    ctx.client.services.add({
      name: 'web',
      service: { name: 'api', argv: ['synthetic-command'] },
      port: 8080,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining("api--web.imp.test serves impd's API"),
  });
});

test('it serves and wakes the named imp over https at its name under the domain, from a stored certificate', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-listeners-https-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const certificate = await createMockCertificate({
    names: ['imp.example.com', '*.imp.example.com'],
  });

  await Bun.write(
    join(dataDir, 'tls', 'certificate.pem'),
    `${certificate.keyPem.trimEnd()}\n${certificate.chainPem}`,
  );

  const ports = claimFreePorts(2);
  const httpsPort = ports.take();

  const ctx = await setupTest({
    dataDir,
    env: {
      // the certificate order and the DNS calls go to a closed port
      IMP_E2E: '1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_HTTPS_PORT: String(httpsPort),
      IMP_HTTP_PORT: String(ports.take()),
    },
  });

  await ctx.createTestImage('ubuntu');

  const web = await createReadyImp(ctx.client, { name: 'web' });
  const docs = await createReadyImp(ctx.client, { name: 'docs' });

  // the server in each imp
  network.use(
    http.get(`http://${web.ip}:${String(web.httpPort)}/`, () =>
      HttpResponse.text('hello from web'),
    ),
    http.get(`http://${docs.ip}:${String(docs.httpPort)}/`, () =>
      HttpResponse.text('hello from docs'),
    ),
  );

  await ctx.client.imps.sleep({ name: 'docs' });

  const body = await waitFor(
    async () => {
      const response = await fetch(`https://127.0.0.1:${String(httpsPort)}/`, {
        headers: { host: 'docs.imp.example.com' },
        tls: { rejectUnauthorized: false },
      });

      return response.text();
    },
    { timeoutMs: 2000 },
  );

  const woken = await ctx.client.imps.get({ name: 'docs' });

  expect(body).toBe('hello from docs');
  expect(woken.state).toBe('running');
});

test('it signs a client in with the owner’s passkey, sends it back to its callback, and trades the code for tokens', async () => {
  const publicPort = claimFreePorts(1).take();
  const origin = `http://127.0.0.1:${String(publicPort)}`;

  // the sign-in pages redirect to the public URL, so it names the port impd really opens
  const ctx = await setupTest({
    env: { IMP_MCP_PUBLIC_URL: origin, IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  const redirect = 'https://client.example/callback';

  const added = await ctx.client.auth.client.add({ name: 'orchard', redirectUris: [redirect] });
  const enrollment = await ctx.client.auth.passkey.enroll();
  const asked = await sendForm(`${origin}/enroll`, { token: enrollment.token }, { origin });
  const askedPage = await asked.text();

  const page = parsePasskeyPage(askedPage);

  invariant(page.mode === 'create');

  const authenticator = buildStubAuthenticator();

  const registration = await authenticator.create(page.options, { origin });

  await sendForm(
    `${origin}/enroll`,
    { token: enrollment.token, credential: JSON.stringify(registration) },
    { origin },
  );

  const verifier = randomBytes(32).toString('base64url');

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: added.clientId,
    redirect_uri: redirect,
    code_challenge: buildPkceChallenge(verifier),
    code_challenge_method: 'S256',
    state: 'pear-tree',
    scope: 'read exec',
    resource: `${origin}/mcp`,
  });

  const signedIn = await runBrowserSignIn(`${origin}/oauth2/authorize?${query.toString()}`, {
    authenticator,
    scopes: ['read', 'exec'],
    imps: 'dev-*',
  });

  const returned = {
    login: signedIn.login.status,
    callback: `${signedIn.back.origin}${signedIn.back.pathname}`,
    iss: signedIn.back.searchParams.get('iss'),
    state: signedIn.back.searchParams.get('state'),
  };

  expect(returned).toStrictEqual({
    login: 200,
    callback: 'https://client.example/callback',
    iss: origin,
    state: 'pear-tree',
  });

  const exchanged = await sendForm(`${origin}/oauth2/token`, {
    grant_type: 'authorization_code',
    client_id: added.clientId,
    code: signedIn.back.searchParams.get('code') ?? '',
    redirect_uri: redirect,
    code_verifier: verifier,
    resource: `${origin}/mcp`,
  });

  const exchangedBody: unknown = await exchanged.json();

  expect({ status: exchanged.status, body: exchangedBody }).toStrictEqual({
    status: 200,
    body: {
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: 900,
      expires_at: expect.any(Number),
      scope: 'read exec offline_access',
    },
  });
});

test('it lists the tools that the scope of a grant allows', async () => {
  const publicPort = claimFreePorts(1).take();
  const origin = `http://127.0.0.1:${String(publicPort)}`;

  const ctx = await setupTest({
    env: { IMP_MCP_PUBLIC_URL: origin, IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  const server = ctx.impd.oauth.server;

  invariant(server);

  const grant = await seedOAuthGrant(server, { scope: 'exec', imps: ['dev-*'] });
  const session = await openRouteMcp(origin, grant.accessToken);

  const listed = await sendMcp({
    origin,
    bearer: grant.accessToken,
    session,
    method: 'tools/list',
  });

  const named = z.object({ name: z.string() });
  const listing = z.object({ result: z.object({ tools: z.array(named) }) });
  const tools = listing.parse(listed.body);

  expect(tools.result.tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_sleep',
    'imp_inspect',
    'imp_list_images',
    'operation_wait',
    'imp_exec',
    'imp_output',
    'imp_stop',
    'imp_read',
    'imp_edit',
    'imp_write',
    'imp_list_checkpoints',
  ]);
});

test('it runs a command in an imp that the consent of a grant names', async () => {
  const publicPort = claimFreePorts(1).take();
  const origin = `http://127.0.0.1:${String(publicPort)}`;

  const ctx = await setupTest({
    env: { IMP_MCP_PUBLIC_URL: origin, IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-1' });

  const imp = await readImpByName(ctx.db, 'dev-1');

  invariant(imp);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    buildStubExecGuest(),
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const server = ctx.impd.oauth.server;

  invariant(server);

  const grant = await seedOAuthGrant(server, { scope: 'exec', imps: ['dev-*'] });
  const session = await openRouteMcp(origin, grant.accessToken);

  const allowed = await sendMcp({
    origin,
    bearer: grant.accessToken,
    session,
    method: 'tools/call',
    params: { name: 'imp_exec', arguments: { imp: 'dev-1', command: 'echo from-the-route' } },
  });

  expect(allowed.body).toStrictEqual({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: '<output>from-the-route\n</output>' }],
      isError: false,
    },
  });
});

test('it refuses a command in an imp that the consent of a grant does not name', async () => {
  const publicPort = claimFreePorts(1).take();
  const origin = `http://127.0.0.1:${String(publicPort)}`;

  const ctx = await setupTest({
    env: { IMP_MCP_PUBLIC_URL: origin, IMP_MCP_PUBLIC_PORT: String(publicPort) },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  const server = ctx.impd.oauth.server;

  invariant(server);

  const grant = await seedOAuthGrant(server, { scope: 'exec', imps: ['dev-*'] });
  const session = await openRouteMcp(origin, grant.accessToken);

  const refused = await sendMcp({
    origin,
    bearer: grant.accessToken,
    session,
    method: 'tools/call',
    params: { name: 'imp_exec', arguments: { imp: 'web', command: 'echo from-the-route' } },
  });

  expect(refused.body).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringMatching(/^NOT_FOUND:/v) }] },
  });
});
