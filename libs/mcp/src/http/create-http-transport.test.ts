import { expect, jest, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { createImpClient } from '@impz/client';
import { buildQueryGate, waitForOutcome } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildMockMcpPrincipal } from '../test-utils/build-mock-mcp-principal';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { buildStubRepeat } from '../test-utils/build-stub-repeat';
import { readMcpAnswer } from '../test-utils/read-mcp-answer';
import { createHttpTransport } from './create-http-transport';
import type { HttpTransportOptions, McpPrincipal } from './create-http-transport';

async function setupTest(options: Pick<TestImpdOptions, 'cloneDisk' | 'guest'> = {}) {
  const gate = buildQueryGate('imps');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    ...options,
    rootToken: 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
    wrapDatabase: (db) => gate.wrap(db),
  });

  const sendClientRequest = (request: Request) => harness.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: 'root-token',
    fetch: sendClientRequest,
  });

  const timer = buildStubRepeat();
  const clock = harness.clock;

  const principals = new Map<string, McpPrincipal>();

  const createTransport = (transportOptions: HttpTransportOptions) => {
    const served = createHttpTransport(transportOptions);

    return {
      ...served,
      respond: (request: Request) => {
        const principal = principals.get(request.headers.get('authorization') ?? '');

        invariant(principal, 'the test registered no principal for the request');

        return served.respond(request, principal);
      },
    };
  };

  const transport = createTransport({ version: '0.0.0', repeat: timer.repeat, clock });

  stack.defer(() => transport.close());

  return {
    gate,
    timer,
    clock,
    advance: harness.advance,
    principals,
    client,
    createTransport,
    transport,
    createTestImage: harness.createTestImage,
    url: harness.url,
    stack,
  };
}

test('it opens a session at initialize and answers with its id', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    repeat: ctx.timer.repeat,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const body = await readMcpAnswer(response);

  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(response.headers.get('mcp-session-id')).toMatch(/^[0-9a-f-]{36}$/u);

  expect(body).toStrictEqual({
    jsonrpc: '2.0',
    id: 0,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'imp', title: 'imp', version: '1.2.3' },
      instructions: expect.any(String),
    },
  });
});

test('it answers a request in the session that initialize opened', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  const body = await readMcpAnswer(response);

  expect(body).toStrictEqual({ jsonrpc: '2.0', id: 1, result: {} });
});

test('it refuses a request outside a session with 400', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(400);

  expect(body).toStrictEqual({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32_000, message: 'no mcp-session-id: initialize first' },
  });
});

test('it refuses a request in an unknown session with 404', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': '00000000-0000-4000-8000-000000000000',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  const body = await response.text();

  expect(response.status).toBe(404);
  expect(body).toBe('no such MCP session\n');
});

test("it refuses a request in another caller's session with 404", async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));
  ctx.principals.set('Bearer bob', buildMockMcpPrincipal({ key: 'bob', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer bob',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(404);
});

test('it refuses a protocol version header it does not support with 400', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
        'mcp-protocol-version': '2024-11-05',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  const body = await response.text();

  expect(response.status).toBe(400);
  expect(body).toInclude('Unsupported protocol version: 2024-11-05');
});

test('it answers a request that names a protocol version it supports', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(200);
});

test('it accepts a notification with 202 and no body', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
  );

  const body = await response.text();

  expect(response.status).toBe(202);
  expect(body).toBe('');
});

test('it lists only the read tools to a read caller', async () => {
  const ctx = await setupTest();

  ctx.principals.set(
    'Bearer reader',
    buildMockMcpPrincipal({ key: 'reader', scope: 'read', client: ctx.client }),
  );

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer reader',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer reader',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
  );

  const json = await readMcpAnswer(response);

  const Tool = z.object({ name: z.string() });
  const body = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(json);

  expect(body.result.tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_inspect',
    'imp_list_images',
    'operation_wait',
    'imp_list_checkpoints',
  ]);
});

test('it streams a tool call’s progress and response as server-sent events', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    progressIntervalMs: 20,
    repeat: ctx.timer.repeat,
  });

  ctx.stack.defer(() => transport.close());
  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {}, _meta: { progressToken: 'p' } },
      }),
    }),
  );

  await ctx.gate.reached;

  ctx.timer.tick(20);
  ctx.gate.release();

  const text = await response.text();

  expect(response.headers.get('content-type')).toBe('text/event-stream');

  const blocks: unknown[] = text.split('\n\n');

  expect(blocks).toStrictEqual([
    expect.stringMatching(/^event: message\ndata: \{.*"method":"notifications\/progress".*\}$/u),
    expect.stringMatching(/^event: message\ndata: \{"result":.*"id":1\}$/u),
    '',
  ]);

  expect(
    text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line): unknown => JSON.parse(line.slice('data: '.length))),
  ).toStrictEqual([
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'p',
        progress: 1,
        message: expect.stringMatching(/^still running after \d+ s$/u),
      },
    },
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'No matches.' }],
        isError: false,
      },
    },
  ]);
});

test('it ends a call only once impd answers, after its stream drops', async () => {
  const ctx = await setupTest();

  const state = { ended: false };

  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  const callEnd = ctx.transport.readCallEnd(response);

  invariant(callEnd);
  invariant(response.body);

  const tracked = (async () => {
    await callEnd;

    state.ended = true;
  })();

  await response.body.cancel();

  await ctx.gate.reached;

  // The SDK has run any cancel the drop set off by the time a later request in
  // the same session answers.
  const ping = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    }),
  );

  const endedBeforeAnswer = state.ended;

  ctx.gate.release();

  await expect(tracked).toResolve();

  expect(ping.status).toBe(200);
  expect(endedBeforeAnswer).toBeFalse();
});

test('it knows no call end for a response that carries no tool call', () => {
  const transport = createHttpTransport({ version: '1.2.3', clock: createFakeClock() });

  onTestFinished(() => transport.close());

  expect(transport.readCallEnd(new Response('x'))).toBeNull();
});

test('it sends keepalive comments on the stream of a call still running', async () => {
  const ctx = await setupTest();

  // The SDK runs the keepalive timer itself, so the test waits on a short real
  // interval.
  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    keepaliveMs: 20,
  });

  ctx.stack.defer(() => transport.close());
  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const call = transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        'mcp-session-id': session,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  await ctx.gate.reached;

  const response = await call;

  invariant(response.body);

  const reader = response.body.getReader();

  onTestFinished(() => reader.cancel());

  const first = await reader.read();

  const bytes: unknown = first.value;

  ctx.gate.release();

  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('the stream sent no bytes');
  }

  expect(new TextDecoder().decode(bytes)).toBe(': keepalive\n\n');
});

// two comments by 10 s and no third before 15 s, so the interval is 5 s
test.each([10_000, 14_999])(
  'it sends two keepalive comments in %i ms of a running call when no interval is set',
  async (durationMs) => {
    const ctx = await setupTest();

    // The SDK runs the keepalive timer itself, so only fake timers move it.
    const transport = ctx.createTransport({
      version: '1.2.3',
      clock: ctx.clock,
    });

    ctx.stack.defer(() => transport.close());
    ctx.gate.arm();
    ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

    const opened = await transport.respond(
      new Request('http://impd.test/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer alice',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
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
    );

    const session = opened.headers.get('mcp-session-id');

    invariant(session !== null);

    jest.useFakeTimers();

    onTestFinished(() => {
      jest.useRealTimers();
    });

    const call = transport.respond(
      new Request('http://impd.test/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer alice',
          'content-type': 'application/json',
          'mcp-session-id': session,
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'imp_list', arguments: {} },
        }),
      }),
    );

    await ctx.gate.reached;

    const response = await call;

    jest.advanceTimersByTime(durationMs);
    jest.useRealTimers();
    ctx.gate.release();

    const text = await response.text();

    expect(text.split('\n\n').filter((frame) => frame.startsWith(':'))).toStrictEqual([
      ': keepalive',
      ': keepalive',
    ]);
  },
);

test('it refuses a POST from a client that takes no event stream with 406', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(406);
});

test('it ends a cancelled call’s stream with no answer', async () => {
  const ctx = await setupTest();

  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const call = ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        'mcp-session-id': session,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  await ctx.gate.reached;

  const cancel = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    }),
  );

  ctx.gate.release();

  const response = await call;
  const body = await response.text();

  expect(cancel.status).toBe(202);
  expect(response.status).toBe(200);
  expect(body.split('\n').filter((line) => line.startsWith('data: '))).toStrictEqual([]);
});

test('it refuses a batch of messages with 400', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify([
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
      ]),
    }),
  );

  expect(response.status).toBe(400);
});

test('it refuses a body that is not JSON with 400 and a parse error', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
      body: '{',
    }),
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(400);

  expect(body).toStrictEqual({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32_700, message: 'parse error: not JSON' },
  });
});

test('it refuses a POST that is not application/json with 415', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer alice', 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(415);
});

test('it refuses a GET with 405 and names the methods it allows', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'GET',
      headers: { authorization: 'Bearer alice' },
    }),
  );

  expect(response.status).toBe(405);
  expect(response.headers.get('allow')).toBe('POST, DELETE');
});

test('it ends a session on DELETE', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const ended = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'DELETE',
      headers: { authorization: 'Bearer alice', 'mcp-session-id': session },
    }),
  );

  const after = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(ended.status).toBe(204);
  expect(after.status).toBe(404);
});

test('it refuses a DELETE of an unknown session with 404', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'DELETE',
      headers: {
        authorization: 'Bearer alice',
        'mcp-session-id': '00000000-0000-4000-8000-000000000000',
      },
    }),
  );

  expect(response.status).toBe(404);
});

test('it ends a caller’s sessions when what it authenticated with ends', async () => {
  const ctx = await setupTest();

  const ends = new AbortController();

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({ key: 'alice', client: ctx.client, ends: ends.signal }),
  );

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  ends.abort();

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({ key: 'alice', client: ctx.client, ends: new AbortController().signal }),
  );

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(404);
});

test('it keeps another caller’s session when one caller’s credential ends', async () => {
  const ctx = await setupTest();

  const ends = new AbortController();

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({ key: 'alice', client: ctx.client, ends: ends.signal }),
  );

  ctx.principals.set(
    'Bearer bob',
    buildMockMcpPrincipal({ key: 'bob', client: ctx.client, ends: new AbortController().signal }),
  );

  await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer bob',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  ends.abort();

  const response = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer bob',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(200);
});

test('it evicts the least recently used idle session of a caller at its limit', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 2, total: 3, idleMs: 60_000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const first = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  ctx.advance(1);

  const second = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  ctx.advance(1);

  const firstSession = first.headers.get('mcp-session-id');
  const secondSession = second.headers.get('mcp-session-id');

  invariant(firstSession !== null);
  invariant(secondSession !== null);

  await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const evicted = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': firstSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  const kept = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': secondSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(evicted.status).toBe(404);
  expect(kept.status).toBe(200);
});

test('it evicts an idle session, never a busy one, when the store is full', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 2, total: 2, idleMs: 60_000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));
  ctx.principals.set('Bearer bob', buildMockMcpPrincipal({ key: 'bob', client: ctx.client }));

  ctx.principals.set(
    'Bearer reader',
    buildMockMcpPrincipal({ key: 'reader', scope: 'read', client: ctx.client }),
  );

  const bobOpened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer bob',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const bobSession = bobOpened.headers.get('mcp-session-id');

  invariant(bobSession !== null);

  const call = transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer bob',
        'content-type': 'application/json',
        'mcp-session-id': bobSession,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  await ctx.gate.reached;

  ctx.advance(1);

  const aliceOpened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const aliceSession = aliceOpened.headers.get('mcp-session-id');

  invariant(aliceSession !== null);

  ctx.advance(1);

  const reader = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer reader',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  ctx.gate.release();

  const answered = await call;

  const alice = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': aliceSession,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(reader.status).toBe(200);
  expect(answered.status).toBe(200);
  expect(alice.status).toBe(404);
});

test('it frees a session whose tool call the SDK refuses before the tool runs', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 1, total: 4, idleMs: 60_000 },
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const refused = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    }),
  );

  await readMcpAnswer(refused);

  ctx.advance(1);

  const next = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  expect(next.status).toBe(200);
});

test('it frees a session whose refused tool call’s stream the client drops unread', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 1, total: 4, idleMs: 60_000 },
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const refused = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    }),
  );

  await refused.body?.cancel();

  ctx.advance(1);

  const next = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  expect(next.status).toBe(200);
});

test('it refuses a call in a session whose id a running call holds, and still answers the first', async () => {
  const ctx = await setupTest();

  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const first = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  await ctx.gate.reached;

  const duplicate = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  const refusal = await readMcpAnswer(duplicate);

  ctx.gate.release();

  const answer = await readMcpAnswer(first);

  expect(refusal).toStrictEqual({
    jsonrpc: '2.0',
    id: 1,
    error: { code: -32_602, message: 'request 1 is already running' },
  });

  expect(answer).toMatchObject({ jsonrpc: '2.0', id: 1, result: { isError: false } });
});

test('it refuses a new session with 429 to a caller whose sessions are all busy', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 1, total: 4, idleMs: 60_000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.gate.arm();
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const call = transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        'mcp-session-id': session,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: {} },
      }),
    }),
  );

  await ctx.gate.reached;

  const refused = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const body = await refused.text();

  ctx.gate.release();

  const answered = await call;

  expect(refused.status).toBe(429);
  expect(answered.status).toBe(200);
  expect(body).toBe('too many MCP sessions: end one with a DELETE first\n');
});

test('it keeps a session used within the idle limit', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 4, total: 4, idleMs: 1000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  ctx.advance(1000);

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(200);
});

test('it ends a session idle past the idle limit', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 4, total: 4, idleMs: 1000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  ctx.advance(1001);

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(404);
});

test('it restarts the idle clock of a session each time it is used', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    limits: { perCaller: 4, total: 4, idleMs: 1000 },
    repeat: ctx.timer.repeat,
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  ctx.advance(1000);

  await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  );

  ctx.advance(1000);

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(200);
});

test('it still answers a cancelled create in a session, so the agent learns what it made', async () => {
  const ctx = await setupTest();

  ctx.gate.arm('artifacts');
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opened = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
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
  );

  const session = opened.headers.get('mcp-session-id');

  invariant(session !== null);

  const call = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_create', arguments: { name: 'box' } },
      }),
    }),
  );

  await ctx.gate.reached;

  const cancel = await ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    }),
  );

  ctx.gate.release();

  const answer = await readMcpAnswer(call);

  expect(cancel.status).toBe(202);

  expect(answer).toMatchObject({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: expect.any(String) }] },
  });
});

test('it lists only the read tools to a read caller over the 2026-07-28 protocol, with no session', async () => {
  const ctx = await setupTest();

  ctx.principals.set(
    'Bearer reader',
    buildMockMcpPrincipal({ key: 'reader', scope: 'read', client: ctx.client }),
  );

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const sessions: (string | null)[] = [];

  const sendRequest = async (url: string | URL, init: RequestInit | undefined) => {
    const response = await ctx.transport.respond(new Request(url.toString(), init));

    sessions.push(response.headers.get('mcp-session-id'));

    return response;
  };

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer reader' } },
      fetch: sendRequest,
    }),
  );

  onTestFinished(() => client.close());

  const listed = await client.listTools();

  expect(listed.tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_inspect',
    'imp_list_images',
    'operation_wait',
    'imp_list_checkpoints',
  ]);

  expect(sessions).toSatisfyAll((session: string | null) => session === null);
});

test('it lists every tool to a manage caller over the 2026-07-28 protocol', async () => {
  const ctx = await setupTest();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    ctx.transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  onTestFinished(() => client.close());

  const listed = await client.listTools();

  expect(listed.tools.map((tool) => tool.name)).toIncludeAllMembers(['imp_create', 'imp_exec']);
});

test('it ends a 2026-07-28 call unanswered when what its caller authenticated with ends', async () => {
  const ctx = await setupTest();

  const ends = new AbortController();

  ctx.gate.arm();

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({ key: 'alice', client: ctx.client, ends: ends.signal }),
  );

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    ctx.transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  onTestFinished(() => client.close());

  const call = client.callTool({ name: 'imp_list', arguments: {} });

  await ctx.gate.reached;

  ends.abort();
  ctx.gate.release();

  await expect(call).rejects.toThrow();
});

test.each([
  ['2025-06-18', 'legacy'],
  ['2026-07-28', { pin: '2026-07-28' }],
] as const)('it answers a waiting create with its operation at close, over %s', async (_, mode) => {
  const cloning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      cloning.resolve();

      await release.promise;
      await copyFile(source, target);
    },
  });

  // runs before the stand-in impd stops, which waits for the clone
  ctx.stack.defer(() => {
    release.resolve();
  });

  await ctx.createTestImage('ubuntu');

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const timers = buildStubAfter();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    after: timers.after,
  });

  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  ctx.stack.defer(() => client.close());

  const call = client.callTool({ name: 'imp_create', arguments: { name: 'box' } });

  await cloning.promise;

  const [operation] = await ctx.client.operations.list();

  invariant(operation);

  const wait = client.callTool({
    name: 'operation_wait',
    arguments: { operation: operation.id },
  });

  await waitFor(() => {
    expect(timers.countPending(50_000)).toBe(2);
  });

  const [created, waited] = await Promise.all([call, wait, transport.close()]);

  expect(created).toMatchObject({
    content: [
      {
        type: 'text',
        text: `pending: operation ${operation.id} is still creating the imp. Call operation_wait with this ID.`,
      },
    ],
    isError: false,
  });

  expect(waited).toMatchObject({
    content: [
      {
        type: 'text',
        text: `pending: operation ${operation.id} is still running. Call operation_wait with this ID.`,
      },
    ],
    isError: false,
  });
});

test('it answers a waiting command with its output so far at close', async () => {
  const exit = Promise.withResolvers<{ code: number; signal?: number }>();

  const ctx = await setupTest({
    guest: {
      exec: (run) => {
        run.onSignal((signal) => {
          exit.resolve({ code: 0, signal });
        });

        run.stdout.write('so far\n');

        return exit.promise;
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({
      key: 'alice',
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
    }),
  );

  const timers = buildStubAfter();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    after: timers.after,
  });

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  ctx.stack.defer(() => client.close());

  const started = await client.callTool({
    name: 'imp_exec',
    arguments: { imp: 'box', command: 'build', waitSeconds: 0 },
  });

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(JSON.stringify(started))
    ?.groups?.['id'];

  invariant(command !== undefined);

  // an offset reads the output again, so the wait below still has it to answer with
  await waitFor(async () => {
    const read = await client.callTool({ name: 'imp_output', arguments: { command, offset: 0 } });

    expect(JSON.stringify(read)).toContain('so far');
  });

  const waiting = client.callTool({
    name: 'imp_output',
    arguments: { command, waitSeconds: 60 },
  });

  const starting = client.callTool({
    name: 'imp_exec',
    arguments: { imp: 'box', command: 'test', waitSeconds: 60 },
  });

  await waitFor(() => {
    expect(timers.countPending(60_000)).toBe(2);
  });

  const [read, exec] = await Promise.all([waiting, starting, transport.close()]);

  expect(read).toMatchObject({
    content: [
      {
        type: 'text',
        text: `<output>so far\n</output>\nCommand ${command} is still running. Use imp_output for more.`,
      },
    ],
    isError: false,
  });

  expect(exec).toMatchObject({
    content: [{ type: 'text', text: expect.stringMatching(/is still running\. Use imp_output/u) }],
    isError: false,
  });
});

test.each([
  ['2025-06-18', 'legacy'],
  ['2026-07-28', { pin: '2026-07-28' }],
] as const)('it ends a command at close while another call runs, over %s', async (_, mode) => {
  const signals: number[] = [];
  const exit = Promise.withResolvers<{ code: number; signal?: number }>();

  const ctx = await setupTest({
    guest: {
      exec: (run) => {
        run.onSignal((signal) => {
          signals.push(signal);
          exit.resolve({ code: 0, signal });
        });

        run.stdout.write('building\n');

        return exit.promise;
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({
      key: 'alice',
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
    }),
  );

  const timers = buildStubAfter();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
    after: timers.after,
  });

  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  ctx.stack.defer(() => client.close());

  const started = await client.callTool({
    name: 'imp_exec',
    arguments: { imp: 'box', command: 'build', waitSeconds: 0 },
  });

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(JSON.stringify(started))
    ?.groups?.['id'];

  invariant(command !== undefined);

  await waitFor(async () => {
    const read = await client.callTool({ name: 'imp_output', arguments: { command, offset: 0 } });

    expect(JSON.stringify(read)).toContain('building');
  });

  ctx.gate.arm('artifacts');

  // the close cuts this call, which fails before the test awaits it
  const slow = Promise.allSettled([
    client.callTool({ name: 'imp_create', arguments: { name: 'slow' } }),
  ]);

  await ctx.gate.reached;

  const closing = transport.close();

  timers.fire(10_000);

  await exit.promise;

  const whileCreating = await waitForOutcome(closing, 50);

  ctx.gate.release();

  await closing;

  await client.close();

  await slow;

  expect(signals).toStrictEqual([15]);
  expect(whileCreating).toBe('hung');
});

test('it opens no session for an initialize whose body ends after the close', async () => {
  const ctx = await setupTest();

  const body = new TransformStream<Uint8Array, Uint8Array>();

  const writer = body.writable.getWriter();

  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const opening = ctx.transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: body.readable,
    }),
  );

  await ctx.transport.close();

  await writer.write(
    new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    ),
  );

  await writer.close();

  const response = await opening;

  expect(response.status).toBe(503);
  expect(response.headers.get('mcp-session-id')).toBeNull();
});

test('it stops a file write that is running at close, and says why', async () => {
  const writing = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<{ code: number; signal?: number }>();
  const signals: number[] = [];

  const ctx = await setupTest({
    guest: {
      exec: (run) => {
        run.onSignal((signal) => {
          signals.push(signal);
          exit.resolve({ code: 0, signal });
        });

        writing.resolve();

        return exit.promise;
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  ctx.principals.set(
    'Bearer alice',
    buildMockMcpPrincipal({
      key: 'alice',
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
    }),
  );

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    ctx.transport.respond(new Request(url.toString(), init));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  ctx.stack.defer(() => client.close());

  const call = client.callTool({
    name: 'imp_write',
    arguments: { imp: 'box', path: '/work/message.txt', content: 'hello' },
  });

  await writing.promise;

  const [answer] = await Promise.all([call, ctx.transport.close()]);

  expect(answer).toMatchObject({
    content: [{ type: 'text', text: 'SERVICE_UNAVAILABLE: impd is stopping' }],
    isError: true,
  });

  expect(signals).toStrictEqual([15]);
});

test('it waits at close for a 2026-07-28 create whose request the client aborted', async () => {
  const ctx = await setupTest();

  const transport = ctx.createTransport({
    version: '1.2.3',
    clock: ctx.clock,
  });

  ctx.stack.defer(() => transport.close());
  ctx.gate.arm('artifacts');
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const abort = new AbortController();

  const sendRequest = (url: string | URL, init: RequestInit | undefined) =>
    transport.respond(new Request(url.toString(), { ...init, signal: abort.signal }));

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  onTestFinished(() => client.close());

  const call = client.callTool({ name: 'imp_create', arguments: { name: 'box' } });

  await ctx.gate.reached;

  abort.abort();

  await expect(call).toReject();

  const closing = transport.close();

  const whileCreating = await waitForOutcome(closing, 50);

  ctx.gate.release();

  await closing;

  expect(whileCreating).toBe('hung');
});

test('it ends the call behind an aborted 2026-07-28 create’s response only when the create does', async () => {
  const ctx = await setupTest();

  ctx.gate.arm('artifacts');
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const client = new Client(
    { name: 'test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );

  const abort = new AbortController();

  const responses: Response[] = [];

  const sendRequest = async (url: string | URL, init: RequestInit | undefined) => {
    const response = await ctx.transport.respond(
      new Request(url.toString(), { ...init, signal: abort.signal }),
    );

    responses.push(response);

    return response;
  };

  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://impd.test/mcp'), {
      requestInit: { headers: { authorization: 'Bearer alice' } },
      fetch: sendRequest,
    }),
  );

  onTestFinished(() => client.close());

  const call = client.callTool({ name: 'imp_create', arguments: { name: 'box' } });

  await ctx.gate.reached;

  abort.abort();

  await expect(call).toReject();

  const aborted = responses.at(-1);

  invariant(aborted);

  const callEnd = ctx.transport.readCallEnd(aborted);

  invariant(callEnd);

  const whileCreating = await waitForOutcome(callEnd, 50);

  ctx.gate.release();

  await callEnd;

  expect(aborted.status).toBe(499);
  expect(whileCreating).toBe('hung');
});

test('it reads the time from a clock whose now reads its own state', async () => {
  const ctx = await setupTest();

  // A method that must run on its clock, so a bare call of it fails.
  const shelfClock = {
    shelfMs: ctx.clock.now(),
    now(): number {
      invariant(this === shelfClock, 'now ran off its clock');

      return this.shelfMs;
    },
    schedule: ctx.clock.schedule,
    sleep: ctx.clock.sleep,
  };

  const transport = ctx.createTransport({ version: '1.2.3', clock: shelfClock });

  ctx.stack.defer(() => transport.close());
  ctx.principals.set('Bearer alice', buildMockMcpPrincipal({ key: 'alice', client: ctx.client }));

  const response = await transport.respond(
    new Request('http://impd.test/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer alice',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    }),
  );

  expect(response.status).toBe(400);
});
