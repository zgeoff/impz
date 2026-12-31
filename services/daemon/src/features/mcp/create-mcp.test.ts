import { expect, mock, onTestFinished, spyOn, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import type { Scope } from '@impz/api';
import { createImpClient } from '@impz/client';
import { readMcpAnswer } from '@impz/mcp/test-utils/read-mcp-answer';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { readRequestFacts } from '../../api/read-request-facts';
import { createMcpLink } from '../../impd/create-mcp-link';
import { readImpByName } from '../../platform/db/list-imps';
import { runWhois } from '../../services/access/auth/create-tailnet-identities';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { buildStubTailscale } from '../../test-utils/network/build-stub-tailscale';
import { startTestWakeProxy } from '../../test-utils/network/start-test-wake-proxy';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildStubExecGuest } from '../../test-utils/vm/build-stub-exec-guest';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startStubExecAgent } from '../../test-utils/vm/start-stub-exec-agent';
import { createMcp } from './create-mcp';

interface SetupOptions extends Pick<TestImpdOptions, 'cloneDisk'> {
  readonly tailscale: Pick<ReturnType<typeof buildStubTailscale>, 'run'>;
}

async function setupTest(options: SetupOptions) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    ...(options.cloneDisk !== undefined && { cloneDisk: options.cloneDisk }),
    boundaries: {
      whois: (address) => runWhois(address, options.tailscale.run),
    },
  });

  const post = (message: object, headers: Readonly<Record<string, string>>, url = harness.url) =>
    fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(message),
    });

  const initialize = (headers: Readonly<Record<string, string>>, url = harness.url) =>
    post(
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
      headers,
      url,
    );

  const openSession = async (secret: string, url = harness.url) => {
    const authorization = `Bearer ${secret}`;

    const opened = await initialize({ authorization }, url);

    const id = opened.headers.get('mcp-session-id');

    invariant(id !== null);

    const send = (message: object) => post(message, { authorization, 'mcp-session-id': id }, url);

    return {
      id,
      send,
      callTool: (name: string, args: object) =>
        send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    };
  };

  const startGuest = async (name: string, guest: ReturnType<typeof buildStubExecGuest>) => {
    const record = await readImpByName(harness.db, name);

    invariant(record);

    const agent = await startStubExecAgent(
      buildTestVmPaths(harness.dataDir, record.id).vsockSocket,
      guest,
    );

    stack.defer(() => {
      agent.close();
    });
  };

  // the wake proxy, with a listener that sends each request to the API
  const startFront = (): string => {
    const proxy = startTestWakeProxy({
      config: {
        ...harness.config,
        apiPort: Number(new URL(harness.url).port),
        proxyPort: claimFreePorts(1).take(),
      },
      db: harness.db,
      imps: harness.impd.imps,
      peers: harness.impd.peers,
    });

    stack.defer(() => proxy.stop());

    const front = proxy.listen({
      port: 0,
      hostname: '127.0.0.1',
      route: () => ({ kind: 'api' }),
    });

    stack.defer(() => front.close('now'));

    return `http://127.0.0.1:${String(front.port)}`;
  };

  return Object.assign(harness, {
    client: createImpClient({ url: harness.url, token: TEST_TOKEN }),
    post,
    initialize,
    openSession,
    startGuest,
    startFront,
    stack,
  });
}

test('it names a nameless create under the one prefix its token may touch', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
  });

  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_create', { image: 'ubuntu' });
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: {
      isError: false,
      content: [{ type: 'text', text: expect.stringMatching(/^Created agent-[a-z0-9]{8} /u) }],
    },
  });
});

test('it audits a tool call as the token that made it', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
  });

  const session = await ctx.openSession(made.secret);
  const answer = await session.callTool('imp_create', { name: 'agent-a', image: 'ubuntu' });

  // the answer is a stream whose headers come first, so the call has ended once the body has
  await answer.text();

  const calls = await listApiCalls(
    ctx.db,
    { kind: 'name', project: null, name: 'agent-a' },
    10,
    null,
  );

  expect(calls).toPartiallyContain({ procedure: 'imps.create', actorName: 'agent', outcome: 'ok' });
});

test('it runs a command in an imp its token may touch', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a' });

  await ctx.startGuest('agent-a', buildStubExecGuest());

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
  });

  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_exec', { imp: 'agent-a', command: 'echo hi' });
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: { isError: false, content: [{ type: 'text', text: '<output>hi\n</output>' }] },
  });
});

test('it refuses a create outside the patterns of its token', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
  });

  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_create', { name: 'other', image: 'ubuntu' });
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: {
      isError: true,
      content: [{ type: 'text', text: expect.stringMatching(/^FORBIDDEN: /u) }],
    },
  });
});

test('it lists only the read tools to a read token', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });
  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });
  const session = await ctx.openSession(made.secret);
  const response = await session.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: {
      tools: [
        { name: 'imp_list' },
        { name: 'imp_inspect' },
        { name: 'imp_list_images' },
        { name: 'operation_wait' },
        { name: 'imp_list_checkpoints' },
      ],
    },
  });
});

test('it lists the imps to a read token', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });
  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_list', {});
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: { isError: false, content: [{ type: 'text', text: expect.stringContaining('box  ') }] },
  });
});

test.each([
  ['imp_inspect', { imp: 'box' }, { scope: 'read', imps: ['agent-*'] }, 'NOT_FOUND'],
  ['imp_exec', { imp: 'box', command: 'echo hi' }, { scope: 'read' }, 'FORBIDDEN'],
  ['imp_write', { imp: 'box', path: '/x', content: 'x' }, { scope: 'read' }, 'FORBIDDEN'],
  ['imp_destroy', { imp: 'box' }, { scope: 'exec' }, 'FORBIDDEN'],
] satisfies [string, object, { scope: Scope; imps?: string[] }, string][])(
  'it refuses what the caller’s token doesn’t allow: %s',
  async (tool, args, token, code) => {
    const ctx = await setupTest({ tailscale: buildStubTailscale() });

    await ctx.createTestImage('ubuntu');

    const guest = buildStubExecGuest();

    await createReadyImp(ctx.client, { name: 'box' });

    await ctx.startGuest('box', guest);

    const made = await ctx.client.tokens.create({ name: 'agent', ...token });
    const session = await ctx.openSession(made.secret);
    const response = await session.callTool(tool, args);
    const body = await readMcpAnswer(response);
    const imps = await ctx.client.imps.list();

    expect(body).toMatchObject({
      id: 1,
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.toStartWith(`${code}: `) }],
      },
    });

    expect(guest.requests).toStrictEqual([]);
    expect(imps.map((imp) => imp.name)).toStrictEqual(['box']);
  },
);

test('it refuses a fork to a token that may grant secrets', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-126' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['agent-*'],
    grantable: ['gh'],
  });

  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_fork', { source: 'agent-a', name: 'agent-b' });
  const body = await readMcpAnswer(response);
  const imps = await ctx.client.imps.list();

  expect(body).toMatchObject({
    id: 1,
    result: {
      isError: true,
      content: [{ type: 'text', text: expect.stringMatching(/^FORBIDDEN: /u) }],
    },
  });

  expect(imps.map((imp) => imp.name)).toStrictEqual(['agent-a']);
});

test('it asks a token with two patterns to name the imp it creates', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  const made = await ctx.client.tokens.create({
    name: 'two',
    scope: 'manage',
    imps: ['a-*', 'b-*'],
  });

  const session = await ctx.openSession(made.secret);
  const response = await session.callTool('imp_create', { image: 'ubuntu' });
  const body = await readMcpAnswer(response);

  expect(body).toStrictEqual({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [
        {
          type: 'text',
          text: 'GUARD: this token may touch only imps matching a-*, b-*, so give the new imp a name that matches',
        },
      ],
      isError: true,
    },
  });
});

test('it refuses a session to a caller other than the one that opened it', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });
  const first = await ctx.client.tokens.create({ name: 'first', scope: 'read' });
  const second = await ctx.client.tokens.create({ name: 'second', scope: 'read' });
  const session = await ctx.openSession(first.secret);

  const response = await ctx.post(
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { authorization: `Bearer ${second.secret}`, 'mcp-session-id': session.id },
  );

  expect(response.status).toBe(404);
});

test('it hides a command from another caller', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const first = await ctx.client.tokens.create({ name: 'first', scope: 'exec' });
  const second = await ctx.client.tokens.create({ name: 'second', scope: 'exec' });
  const owner = await ctx.openSession(first.secret);
  const other = await ctx.openSession(second.secret);

  const started = await owner.callTool('imp_exec', {
    imp: 'box',
    command: 'sleepy',
    waitSeconds: 0,
  });

  const text = await started.text();

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(text)?.groups?.['id'];

  invariant(command !== undefined);

  const tried = await other.callTool('imp_output', { command });
  const refused = await readMcpAnswer(tried);
  const missing = await other.callTool('imp_output', { command: crypto.randomUUID() });
  const unknown = await readMcpAnswer(missing);
  const kept = await owner.callTool('imp_output', { command, waitSeconds: 0 });
  const own = await readMcpAnswer(kept);

  expect(refused).toStrictEqual(unknown);
  expect(refused).toMatchObject({ result: { isError: true } });
  expect(own).toMatchObject({ result: { isError: false } });
  expect(guest.signals).toStrictEqual([]);
});

test('it answers COMMAND_LOST after a restart, and for another caller’s command', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const first = await ctx.client.tokens.create({ name: 'first', scope: 'exec' });
  const second = await ctx.client.tokens.create({ name: 'second', scope: 'exec' });
  const owner = await ctx.openSession(first.secret);
  const other = await ctx.openSession(second.secret);

  const started = await owner.callTool('imp_exec', {
    imp: 'box',
    command: 'sleepy',
    waitSeconds: 0,
  });

  const text = await started.text();

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(text)?.groups?.['id'];

  invariant(command !== undefined);

  const tried = await other.callTool('imp_output', { command });
  const refused = await readMcpAnswer(tried);

  await ctx.restartImpd();

  const restarted = await ctx.openSession(first.secret, ctx.url);
  const read = await restarted.callTool('imp_output', { command });
  const output = await readMcpAnswer(read);
  const stopped = await restarted.callTool('imp_stop', { command });
  const stop = await readMcpAnswer(stopped);

  const lost = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'COMMAND_LOST: impd has no such command. It may have restarted; look in the imp before you run it again',
        },
      ],
    },
  };

  expect([refused, output, stop]).toStrictEqual([lost, lost, lost]);
});

test('it runs a command, reads the rest of its output and stops it', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const talked = Promise.withResolvers<void>();
  const guest = buildStubExecGuest({ wait: () => talked.promise });

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const session = await ctx.openSession(TEST_TOKEN);

  const started = await session.callTool('imp_exec', {
    imp: 'box',
    command: 'talk 1',
    waitSeconds: 0,
  });

  const opening = await started.text();

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(opening)?.groups?.['id'];

  invariant(command !== undefined);

  const printed = [opening];

  const waitForOutput = (line: string) =>
    waitFor(async () => {
      const response = await session.callTool('imp_output', { command, waitSeconds: 0 });
      const output = await response.text();

      printed.push(output);

      expect(printed.join('')).toContain(line);
    });

  await waitForOutput('first');

  talked.resolve();

  await waitForOutput('rest');

  const stopped = await session.callTool('imp_stop', { command });
  const last = await readMcpAnswer(stopped);

  expect(printed.join('').match(/first|rest/gu)).toStrictEqual(['first', 'rest']);

  expect(last).toMatchObject({
    result: { isError: false, content: [{ type: 'text', text: 'Stopped.' }] },
  });

  expect(guest.signals).toStrictEqual(['talk 1:15']);
});

test('it ends the streamed call and running command of a token that is removed', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec' });
  const session = await ctx.openSession(made.secret);

  const call = session.callTool('imp_exec', { imp: 'box', command: 'sleepy' });

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  await ctx.client.tokens.remove({ name: 'agent' });

  const response = await call;
  const text = await response.text();

  await waitFor(() => {
    invariant(guest.closed[0] !== undefined);
  });

  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');

  expect(
    text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line): unknown => JSON.parse(line.slice('data: '.length))),
  ).toStrictEqual([]);

  expect(guest.closed).toStrictEqual(['sleepy']);
});

test('it refuses the session of a removed token with 401', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });
  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec' });
  const session = await ctx.openSession(made.secret);

  await ctx.client.tokens.remove({ name: 'agent' });

  const response = await session.send({ jsonrpc: '2.0', id: 1, method: 'ping' });

  expect(response.status).toBe(401);
});

test('it refuses a caller with no token and no handed-over address with 401', async () => {
  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest({ tailscale: buildStubTailscale() });
  const response = await ctx.initialize({});

  expect({
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
  }).toStrictEqual({ status: 401, challenge: 'Bearer' });
});

test('it serves a tailnet identity the wake proxy hands over the imps its rule allows', async () => {
  const tailscale = buildStubTailscale();

  tailscale.registerPeer('100.101.102.103', { node: 'laptop', login: 'alice@example.com' });

  updateEnv(
    'IMP_TAILNET_IDENTITIES',
    '[{"match":"user:alice@example.com","scope":"exec","imps":["dev-*"]}]',
  );

  const ctx = await setupTest({ tailscale });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  const opened = await ctx.initialize({
    'x-imp-peer': ctx.impd.peers.register('100.101.102.103'),
  });

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.post(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    },
    { 'mcp-session-id': session, 'x-imp-peer': ctx.impd.peers.register('100.101.102.103') },
  );

  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: {
      isError: false,
      content: [{ type: 'text', text: expect.stringContaining('dev-a  ') }],
    },
  });

  expect(JSON.stringify(body)).not.toInclude('prod');
});

test.each([
  ['an Origin on another site', { origin: 'http://evil.example' }, 403],
  ['a cross-site Sec-Fetch-Site', { 'sec-fetch-site': 'cross-site' }, 403],
  [
    'a same-site Sec-Fetch-Site',
    { 'sec-fetch-site': 'same-site', origin: 'http://impd.example' },
    403,
  ],
  [
    'a same-origin Sec-Fetch-Site whatever the Origin',
    { 'sec-fetch-site': 'same-origin', origin: 'http://evil.example' },
    400,
  ],
  ['its own host as the Origin, over another scheme', { origin: 'https://impd.example' }, 400],
])('it answers a page that sends %s with %d', async (_label, headers, status) => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  const response = await ctx.post(
    { jsonrpc: '2.0', id: 0, method: 'ping' },
    { authorization: `Bearer ${TEST_TOKEN}`, host: 'impd.example', ...headers },
  );

  expect(response.status).toBe(status);
});

test.each([
  ['POST', 'api'],
  ['GET', 'api'],
  ['POST', 'public'],
  ['GET', 'public'],
] as const)(
  'it answers 403 to a page of another origin, and asks for no caller: %s on the %s listener',
  async (method, listener) => {
    const logs = captureImpdLogs();
    const link = createMcpLink(createFakeClock(), 'https://imp.example');
    const findCaller = mock(() => Promise.resolve(null));

    link.connect({
      findCaller,
      send: () => Promise.reject(new Error('No caller was found.')),
      connect: () => {
        throw new Error('No caller was found.');
      },
    });

    const [route] = createMcp(link.deps).routes;

    const request = new Request('https://imp.example/mcp', {
      method,
      headers: { origin: 'https://evil.example', authorization: `Bearer ${TEST_TOKEN}` },
    });

    const response = await route.handle(
      request,
      readRequestFacts(request, { listener, peerAddress: null, takesCookies: false }),
    );

    const text = await response.text();

    expect({ status: response.status, text, logs }).toStrictEqual({
      status: 403,
      text: 'a page on another origin may not call MCP\n',
      logs: [`WARNING impd.${listener} mcp: a page on another origin may not call MCP`],
    });

    expect(findCaller).not.toHaveBeenCalled();
  },
);

test('it answers a waiting create when it stops', async () => {
  const cloning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const ctx = await setupTest({
    tailscale: buildStubTailscale(),
    cloneDisk: async (source, target) => {
      cloning.resolve();

      await release.promise;
      await copyFile(source, target);
    },
  });

  ctx.stack.defer(() => {
    release.resolve();
  });

  await ctx.createTestImage('ubuntu');

  const session = await ctx.openSession(TEST_TOKEN);
  const response = await session.callTool('imp_create', { name: 'box' });

  await cloning.promise;

  const [operation] = await ctx.client.operations.list();

  const stopping = ctx.impd.stop({ sleepImps: false });

  const answer = await readMcpAnswer(response);

  release.resolve();

  await stopping;

  invariant(operation);

  expect(answer).toMatchObject({
    id: 1,
    result: {
      isError: false,
      content: [
        {
          type: 'text',
          text: `pending: operation ${operation.id} is still creating the imp. Call operation_wait with this ID.`,
        },
      ],
    },
  });
});

test('it ends a running command when impd stops', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const session = await ctx.openSession(TEST_TOKEN);

  const started = await session.callTool('imp_exec', {
    imp: 'box',
    command: 'sleepy',
    waitSeconds: 0,
  });

  await started.text();

  await waitFor(() => {
    expect(guest.requests).toHaveLength(1);
  });

  await ctx.impd.stop({ sleepImps: false });

  expect(guest.signals).toStrictEqual(['sleepy:15']);
});

test('it answers a tool call through the wake proxy’s API route', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const session = await ctx.openSession(TEST_TOKEN, ctx.startFront());
  const response = await session.callTool('imp_list', {});
  const body = await readMcpAnswer(response);

  expect(body).toMatchObject({
    id: 1,
    result: { isError: false, content: [{ type: 'text', text: expect.stringContaining('box  ') }] },
  });
});

test('it answers a long JSON tool call through the wake proxy', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const done = Promise.withResolvers<void>();
  const guest = buildStubExecGuest({ wait: () => done.promise });

  ctx.stack.defer(() => {
    done.resolve();
  });

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const via = ctx.startFront();

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const answers: (string | null)[] = [];

  const sendRequest = async (url: string | URL, init: RequestInit | undefined) => {
    const response = await fetch(url, init);

    answers.push(response.headers.get('content-type'));

    return response;
  };

  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${via}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
      fetch: sendRequest,
    }),
  );

  ctx.stack.defer(() => client.close());

  const call = client.callTool({
    name: 'imp_exec',
    arguments: { imp: 'box', command: 'wait 1' },
  });

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  done.resolve();

  const result = await call;

  expect(answers).toSatisfyAll((type: string | null) => type === 'application/json');

  expect(result).toMatchObject({
    isError: false,
    content: [{ type: 'text', text: '<output>waited\n</output>' }],
  });
});

test('it lifts the server’s idle timeout from a call through the wake proxy before the tool answers', async () => {
  const ctx = await setupTest({ tailscale: buildStubTailscale() });

  await ctx.createTestImage('ubuntu');

  const done = Promise.withResolvers<void>();
  const guest = buildStubExecGuest({ wait: () => done.promise });

  ctx.stack.defer(() => {
    done.resolve();
  });

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.startGuest('box', guest);

  const via = ctx.startFront();
  const server = ctx.impd.app.server;

  invariant(server);

  const timeout = spyOn(server, 'timeout');

  const session = await ctx.openSession(TEST_TOKEN, via);

  const call = session.callTool('imp_exec', { imp: 'box', command: 'wait 1' });

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  const callsBeforeAnswer = timeout.mock.calls.length;

  done.resolve();

  const response = await call;
  const text = await response.text();

  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line): unknown => JSON.parse(line.slice('data: '.length)));

  const lifted = timeout.mock.calls.map(([request, seconds]) => ({
    session: request.headers.get('mcp-session-id'),
    seconds,
  }));

  expect({
    callsBeforeAnswer,
    lifted,
    contentType: response.headers.get('content-type'),
    events,
  }).toStrictEqual({
    callsBeforeAnswer: 2,
    lifted: [
      { session: null, seconds: 0 },
      { session: session.id, seconds: 0 },
    ],
    contentType: 'text/event-stream',
    events: [
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: false,
          content: [{ type: 'text', text: '<output>waited\n</output>' }],
        },
      },
    ],
  });
});
