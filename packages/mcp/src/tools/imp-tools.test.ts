import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import {
  buildStubExecGuest,
  buildStubImpdReleaseFetch,
  readImpByName,
  startStubExecAgent,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { readSleepMeta } from '@impz/daemon/test-utils/vm/read-sleep-meta';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildImpGuard, createPatternGuard } from '../imp-guard';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest(env: Readonly<Record<string, string>> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env,
    cgroups: buildStubCpuCgroups().cgroups,
    rootToken: 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  const db = harness.db;
  const dataDir = harness.dataDir;
  const impd = harness.impd;
  const url = harness.url;
  const mcp = createMcpServer({ version: '1.2.3' });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  const reply = (message: string) => {
    sent.push(JSON.parse(message));
  };

  const callFork = async (args: Readonly<Record<string, unknown>>) => {
    await mcp.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'imp_fork', arguments: args },
      }),
      {
        reply,
        client: createImpClient({ url, token: 'root-token' }),
        guard: buildImpGuard({ all: true }),
        scope: 'manage',
      },
    );
  };

  return {
    callFork,
    db,
    dataDir,
    fake: harness.fake,
    stack,
    url,
    createTestImage: harness.createTestImage,
    rootClient: createImpClient({ url, token: 'root-token' }),
    sendToImpd: (request: Request) => impd.api.app.handle(request),
    mcp,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test('it creates an imp and answers with it as impd stores it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { name: 'dev', image: 'ubuntu' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const created = await ctx.rootClient.imps.get({ name: 'dev' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(created));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(created.state).toBe('running');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
        },
        isError: false,
      },
    },
  ]);
});

test('it lists the imps with their state', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });
  await ctx.rootClient.imps.create({ name: 'off' });
  await ctx.rootClient.imps.stop({ name: 'off' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'read',
    },
  );

  const dev = await ctx.rootClient.imps.get({ name: 'dev' });
  const off = await ctx.rootClient.imps.get({ name: 'off' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify([dev, off]));

  const [storedDev, storedOff] = z
    .tuple([
      z.looseObject({ resources: z.looseObject({}) }),
      z.looseObject({ resources: z.looseObject({}) }),
    ])
    .parse(json);

  expect(dev.state).toBe('running');
  expect(off.state).toBe('stopped');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imps: [
            {
              ...storedDev,

              // its awake time runs on the wall clock between the answer and the read
              resources: { ...storedDev.resources, awakeMs: expect.any(Number) },
            },
            {
              ...storedOff,
              resources: { ...storedOff.resources, awakeMs: expect.any(Number) },
            },
          ],
        },
        isError: false,
      },
    },
  ]);
});

test('it gives the list as JSON text, dates as ISO strings, that parses to its structured content', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'read',
    },
  );

  const Text = z.object({ text: z.string() });
  const Result = z.object({ content: z.tuple([Text]), structuredContent: z.unknown() });
  const result = z.object({ result: Result }).parse(ctx.sent[0]).result;

  expect(JSON.parse(result.content[0].text)).toStrictEqual(result.structuredContent);
});

test('it hides the imps the guard does not allow from the list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'prod' });
  await ctx.rootClient.imps.create({ name: 'agent-one' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ prefix: 'agent-' }),
      scope: 'manage',
    },
  );

  const allowed = await ctx.rootClient.imps.get({ name: 'agent-one' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(allowed));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imps: [
            {
              ...stored,

              // its awake time runs on the wall clock between the answer and the read
              resources: { ...stored.resources, awakeMs: expect.any(Number) },
            },
          ],
        },
        isError: false,
      },
    },
  ]);
});

test.each([
  ['imp_destroy', { name: 'prod' }],
  ['imp_restore', { name: 'prod', checkpoint: 'x' }],
  ['imp_exec', { name: 'prod', command: 'echo hi' }],
  ['imp_write_file', { name: 'prod', path: '/x', content: 'x' }],
  ['imp_fork', { source: 'prod', name: 'agent-two' }],
  ['imp_fork', { source: 'agent-one', name: 'other' }],
  ['imp_create', { name: 'other' }],
] as const)('it refuses %s with %o past the guard before impd acts', async (tool, args) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await ctx.rootClient.imps.create({ name: 'prod' });
  await ctx.rootClient.imps.create({ name: 'agent-one' });

  const record = await readImpByName(ctx.db, 'prod');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ prefix: 'agent-' }),
      scope: 'manage',
    },
  );

  const remaining = await ctx.rootClient.imps.list();

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringMatching(/^GUARD: /u) }],
        isError: true,
      },
    },
  ]);

  expect(remaining.map((imp) => imp.name)).toStrictEqual(['agent-one', 'prod']);
  expect(guest.requests).toStrictEqual([]);
});

test('it names a nameless create under the prefix', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { image: 'ubuntu' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ prefix: 'agent-' }),
      scope: 'manage',
    },
  );

  const imps = await ctx.rootClient.imps.list();

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(imps));
  const [stored] = z.tuple([z.looseObject({ resources: z.looseObject({}) })]).parse(json);

  expect(imps).toMatchObject([{ name: expect.stringMatching(/^agent-[a-z0-9]{8}$/u) }]);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
        },
        isError: false,
      },
    },
  ]);
});

test('it refuses a nameless create under an allow-list alone', async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { image: 'ubuntu' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ allow: ['box'] }),
      scope: 'manage',
    },
  );

  const imps = await ctx.rootClient.imps.list();

  expect(imps).toStrictEqual([]);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'GUARD: give a name: the imps box' }],
        isError: true,
      },
    },
  ]);
});

test('it creates an imp the allow-list names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { name: 'box', image: 'ubuntu' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ allow: ['box'] }),
      scope: 'manage',
    },
  );

  const created = await ctx.rootClient.imps.get({ name: 'box' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(created));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
        },
        isError: false,
      },
    },
  ]);
});

test('it puts an imp to sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_sleep', arguments: { name: 'dev' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const slept = await ctx.rootClient.imps.get({ name: 'dev' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(slept));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(slept.state).toBe('sleeping');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
        },
        isError: false,
      },
    },
  ]);
});

test("it answers with an imp's URLs", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_url', arguments: { name: 'dev' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'read',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          local: 'http://dev.imp.localhost:7080',
          https: null,
          public: null,
          service: null,
          tailnet: null,
        },
        isError: false,
      },
    },
  ]);
});

test('it destroys an imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_destroy', arguments: { name: 'dev' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const remaining = await ctx.rootClient.imps.list();

  expect(remaining).toStrictEqual([]);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '{\n  "destroyed": "dev"\n}' }],
        structuredContent: { destroyed: 'dev' },
        isError: false,
      },
    },
  ]);
});

test("it answers impd's error as an isError result led by its code", async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_sleep', arguments: { name: 'ghost' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringMatching(/^NOT_FOUND: /u) }],
        isError: true,
      },
    },
  ]);
});

test('it answers arguments that fail the schema with an isError result naming each field', async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { name: 'Not A Name', extra: 1 } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'Input validation error: Invalid arguments for tool imp_create: name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens, Unrecognized key: "extra"',
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it lists the images', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_image_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'read',
    },
  );

  const images = await ctx.rootClient.images.list();

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const stored: unknown = JSON.parse(JSON.stringify(images));

  expect(images).toPartiallyContain({ name: image.name });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: { images: stored },
        isError: false,
      },
    },
  ]);
});

test('it lists to a token for some imps the images that only other imps boot from', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.createTestImage('alpine');
  await ctx.rootClient.imps.create({ name: 'work-a', image: 'alpine' });

  const made = await ctx.rootClient.tokens.create({
    name: 'assistant',
    scope: 'read',
    imps: ['home-*'],
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_image_list', arguments: {} },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: made.secret }),
      guard: createPatternGuard(['home-*']),
      scope: 'read',
    },
  );

  const Image = z.object({ name: z.string() });
  const Listed = z.object({ structuredContent: z.object({ images: z.array(Image) }) });
  const Answer = z.object({ result: Listed });
  const images = Answer.parse(ctx.sent[0]).result.structuredContent.images;

  expect(images.map((image) => image.name)).toIncludeSameMembers(['ubuntu', 'alpine']);
});

test('it forks a sleeping imp from a checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'asleep' });
  await ctx.rootClient.checkpoints.create({ name: 'asleep', label: 'before' });
  await ctx.rootClient.imps.sleep({ name: 'asleep' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_fork',
        arguments: { source: 'asleep', name: 'fork-a', checkpoint: 'before' },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'fork-a' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
          grantsNotCopied: [],
        },
        isError: false,
      },
    },
  ]);
});

test('it forks a stopped imp as it is now', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'off' });
  await ctx.rootClient.imps.stop({ name: 'off' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'off', name: 'fork-b' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'fork-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
          grantsNotCopied: [],
        },
        isError: false,
      },
    },
  ]);
});

test('it names beside the fork the grants a scoped token could not copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev-a' });
  await ctx.rootClient.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-168' });
  await ctx.rootClient.grants.add({ name: 'dev-a', secret: 'gh' });

  const made = await ctx.rootClient.tokens.create({
    name: 'mcp',
    scope: 'manage',
    imps: ['dev-*'],
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: made.secret }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'dev-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const stored = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: {
            ...stored,

            // its awake time runs on the wall clock between the answer and the read
            resources: { ...stored.resources, awakeMs: expect.any(Number) },
          },
          grantsNotCopied: [{ secret: 'gh', reason: 'not-grantable' }],
        },
        isError: false,
      },
    },
  ]);
});

test('it reports beside the fork each grant it did not get', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const mcp = createMcpServer({ version: '1.2.3' });

  ctx.stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  await ctx.rootClient.imps.create({ name: 'dev-a' });
  await ctx.rootClient.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-1' });
  await ctx.rootClient.grants.add({ name: 'dev-a', secret: 'gh' });

  const made = await ctx.rootClient.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev-*'],
  });

  await mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: (message) => {
        sent.push(JSON.parse(message));
      },
      client: createImpClient({
        url: 'http://impd.test',
        token: made.secret,
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'dev-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const read = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  // its awake time runs on the wall clock between the answer and the read
  const wire = {
    ...read,
    resources: { ...read.resources, awakeMs: expect.any(Number) },
  };

  expect(sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: wire,
          grantsNotCopied: [{ secret: 'gh', reason: 'not-grantable' }],
        },
        isError: false,
      },
    },
  ]);
});

test('it reports an empty grant report beside a fork that got every grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const mcp = createMcpServer({ version: '1.2.3' });

  ctx.stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  await ctx.rootClient.imps.create({ name: 'dev-a' });

  await mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: (message) => {
        sent.push(JSON.parse(message));
      },
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'dev-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const read = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  // its awake time runs on the wall clock between the answer and the read
  const wire = {
    ...read,
    resources: { ...read.resources, awakeMs: expect.any(Number) },
  };

  expect(sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: wire,
          grantsNotCopied: [],
        },
        isError: false,
      },
    },
  ]);
});

test('it reports beside the fork why it got none of the grants', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const mcp = createMcpServer({ version: '1.2.3' });

  ctx.stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  await ctx.rootClient.imps.create({ name: 'dev-a' });
  await ctx.db.schema.dropTable('grants').execute();

  await mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: (message) => {
        sent.push(JSON.parse(message));
      },
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'dev-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const read = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  // its awake time runs on the wall clock between the answer and the read
  const wire = {
    ...read,
    resources: { ...read.resources, awakeMs: expect.any(Number) },
  };

  expect(sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: {
          imp: wire,
          grantsNotCopied: [],
          grantsError:
            "the source's grants could not be copied, so the fork has none; impd's log has the cause",
        },
        isError: false,
      },
    },
  ]);
});

test('it leaves the grant report out of a fork from an impd that sends none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const mcp = createMcpServer({ version: '1.2.3' });

  ctx.stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  await ctx.rootClient.imps.create({ name: 'dev-a' });

  await mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: (message) => {
        sent.push(JSON.parse(message));
      },
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',

        fetch: buildStubImpdReleaseFetch(ctx.sendToImpd, {
          withoutFields: { 'imps/fork': ['grantsNotCopied', 'grantsError'] },
        }).fetch,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const forked = await ctx.rootClient.imps.get({ name: 'dev-b' });

  // oxlint-disable-next-line prefer-structured-clone -- the JSON round trip is the point
  const json: unknown = JSON.parse(JSON.stringify(forked));
  const read = z.looseObject({ resources: z.looseObject({}) }).parse(json);

  // its awake time runs on the wall clock between the answer and the read
  const wire = {
    ...read,
    resources: { ...read.resources, awakeMs: expect.any(Number) },
  };

  expect(sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        structuredContent: { imp: wire },
        isError: false,
      },
    },
  ]);
});

test('it gives the fork as indented JSON text beside its structured content', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const mcp = createMcpServer({ version: '1.2.3' });

  ctx.stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  await ctx.rootClient.imps.create({ name: 'dev-a' });

  await mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev-a', name: 'dev-b' } },
    }),
    {
      reply: (message) => {
        sent.push(JSON.parse(message));
      },
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const Text = z.object({ text: z.string() });
  const Result = z.object({ content: z.tuple([Text]), structuredContent: z.unknown() });
  const result = z.object({ result: Result }).parse(sent[0]).result;

  expect(result.content[0].text).toBe(JSON.stringify(result.structuredContent, null, 2));
});

test('it creates an imp in a project with its labels', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_create',
        arguments: { name: 'pr-142', image: 'ubuntu', project: 'shop', labels: { tier: 'web' } },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const created = await ctx.rootClient.imps.get({ name: 'shop/pr-142' });

  expect(created).toMatchObject({ project: 'shop', labels: { tier: 'web' } });
});

test('it forks an imp into another project with its own labels', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'pr-142', project: 'shop', labels: { tier: 'web' } });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_fork',
        arguments: {
          source: 'shop/pr-142',
          name: 'pr-143',
          project: 'blog',
          labels: { env: 'dev' },
        },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const fork = await ctx.rootClient.imps.get({ name: 'blog/pr-143' });

  expect(fork).toMatchObject({ project: 'blog', labels: { env: 'dev' } });
});

test('it checks the guard against the project a fork inherits from its source', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'pr-142', project: 'shop' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'shop/pr-142', name: 'pr-143' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ allow: ['shop/pr-142', 'pr-143'] }),
      scope: 'manage',
    },
  );

  const bare = await readImpByName(ctx.db, 'pr-143');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: expect.stringContaining("imp shop/pr-143 is outside this server's guard"),
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(bare).toBeUndefined();
});

test('it forks into the inherited project when the guard allows that name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'pr-142', project: 'shop' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'shop/pr-142', name: 'pr-143' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ allow: ['shop/pr-142', 'shop/pr-143'] }),
      scope: 'manage',
    },
  );

  const fork = await ctx.rootClient.imps.get({ name: 'shop/pr-143' });

  expect(fork.project).toBe('shop');
});

test('it forks into the project the guard checked when the source moves before the fork', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const source = await ctx.rootClient.imps.create({ name: 'pr-142', project: 'shop' });

  const client = createImpClient({
    url: ctx.url,
    token: 'root-token',
    fetch: async (request) => {
      const response = await ctx.sendToImpd(request);

      if (new URL(request.url).pathname.endsWith('/imps/get')) {
        await ctx.rootClient.imps.update({ name: source.id, project: 'other' });
      }

      return response;
    },
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: source.id, name: 'pr-143' } },
    }),
    {
      reply: ctx.reply,
      client,
      guard: buildImpGuard({ allow: [source.id, 'shop/pr-143'] }),
      scope: 'manage',
    },
  );

  const fork = await ctx.rootClient.imps.get({ name: 'shop/pr-143' });

  expect(fork.project).toBe('shop');
});

test.each([
  { tool: 'imp_create', fields: '"name":"dev","image":"ubuntu"' },
  { tool: 'imp_fork', fields: '"source":"pr-142","name":"copy"' },
])(
  'it refuses a $tool label named __proto__ instead of dropping it, and changes nothing',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.rootClient.imps.create({ name: 'pr-142', labels: { tier: 'web' } });

    await ctx.mcp.receive(
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${row.tool}","arguments":{${row.fields},"labels":{"__proto__":"x"}}}}`,
      {
        reply: ctx.reply,
        client: createImpClient({ url: ctx.url, token: 'root-token' }),
        guard: buildImpGuard({ all: true }),
        scope: 'manage',
      },
    );

    const madeName = row.tool === 'imp_create' ? 'dev' : 'copy';

    const made = await readImpByName(ctx.db, madeName);

    expect(ctx.sent).toStrictEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: expect.stringContaining('a label key may not be __proto__'),
            },
          ],
          isError: true,
        },
      },
    ]);

    expect(made).toBeUndefined();
  },
);

test('it lists the labels of imp_create as an object of text values', async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  const [listed] = ctx.sent;

  const labels = expect.objectContaining({
    type: 'object',
    additionalProperties: { type: 'string' },
  });

  const properties = expect.objectContaining({ labels });
  const inputSchema = expect.objectContaining({ properties });
  const createTool = expect.objectContaining({ name: 'imp_create', inputSchema });

  expect(listed).toMatchObject({ result: { tools: expect.arrayContaining([createTool]) } });
});

test.each([
  {
    tool: 'imp_create',
    fields: { name: 'pr-142', image: 'ubuntu', project: 'shop' },
    made: 'pr-142',
  },
  {
    tool: 'imp_create',
    fields: { name: 'pr-142', image: 'ubuntu', labels: { tier: 'web' } },
    made: 'pr-142',
  },
  { tool: 'imp_fork', fields: { source: 'dev', name: 'copy', project: 'shop' }, made: 'copy' },
  {
    tool: 'imp_fork',
    fields: { source: 'dev', name: 'copy', labels: { tier: 'web' } },
    made: 'copy',
  },
])(
  'it refuses $tool with a project or labels on an impd from before projects, and sends no write',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.rootClient.imps.create({ name: 'dev' });

    const older = buildStubImpdReleaseFetch(ctx.sendToImpd, { withoutFeatures: ['projects'] });

    await ctx.mcp.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: row.tool, arguments: row.fields },
      }),
      {
        reply: ctx.reply,
        client: createImpClient({
          url: 'http://impd.test',
          token: 'root-token',
          fetch: older.fetch,
        }),
        guard: buildImpGuard({ all: true }),
        scope: 'manage',
      },
    );

    const made = await readImpByName(ctx.db, row.made);

    expect({
      writes: older.calls.filter((call) => call === 'imps/create' || call === 'imps/fork'),
      made,
      sent: ctx.sent,
    }).toStrictEqual({
      writes: [],
      made: undefined,
      sent: [
        {
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: expect.stringContaining('this impd has no projects or labels on an imp'),
              },
            ],
            isError: true,
          },
        },
      ],
    });
  },
);

test('it forks the memory of a running imp when memory is true', async () => {
  const ctx = await setupTest({ IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' });

  ctx.fake.agent.version = '0.22.0';

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });
  await ctx.callFork({ source: 'dev', name: 'dev-live', memory: true });

  const fork = await readImpByName(ctx.db, 'dev-live');

  invariant(fork);

  const meta = await readSleepMeta(ctx.db, fork.id);

  expect({ isError: ctx.sent, isMemoryFork: meta?.fork !== undefined }).toStrictEqual({
    isError: [expect.objectContaining({ result: expect.objectContaining({ isError: false }) })],
    isMemoryFork: true,
  });
});

test('it forks the disk of a running imp when memory is left off', async () => {
  const ctx = await setupTest({ IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' });

  ctx.fake.agent.version = '0.22.0';

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });
  await ctx.callFork({ source: 'dev', name: 'dev-disk' });

  const fork = await readImpByName(ctx.db, 'dev-disk');

  invariant(fork);

  const meta = await readSleepMeta(ctx.db, fork.id);

  expect(meta?.fork).toBeUndefined();
});

test('it answers a memory fork of a stopped imp with the refusal code', async () => {
  const ctx = await setupTest({ IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' });

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'off' });
  await ctx.rootClient.imps.stop({ name: 'off' });
  await ctx.callFork({ source: 'off', name: 'off-live', memory: true });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringMatching(/^INVALID_STATE: /u) }],
        isError: true,
      },
    },
  ]);
});

test('it refuses memory with a checkpoint before it calls impd', async () => {
  const ctx = await setupTest({ IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' });

  await ctx.callFork({ source: 'dev', name: 'dev-live', memory: true, checkpoint: 'one' });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'a memory fork copies a running imp and takes no checkpoint: drop memory, or drop checkpoint',
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it refuses a memory fork on an impd from before memory forks, and makes no fork', async () => {
  const ctx = await setupTest({ IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' });

  await ctx.createTestImage('ubuntu');
  await ctx.rootClient.imps.create({ name: 'dev' });

  const older = startStubImpdRelease(ctx.stack, ctx.sendToImpd, {
    withoutFeatures: ['memoryForks'],
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'dev', name: 'dev-live', memory: true } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: older.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect({ sent: ctx.sent, fork: await readImpByName(ctx.db, 'dev-live') }).toStrictEqual({
    sent: [
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: 'this impd does not advertise memory forks and would not be asked to make a memory fork; nothing was changed',
            },
          ],
          isError: true,
        },
      },
    ],
    fork: undefined,
  });
});
