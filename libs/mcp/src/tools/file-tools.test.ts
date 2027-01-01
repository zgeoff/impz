import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { buildStubExecGuest, readImpByName, startStubExecAgent } from '@impz/daemon/test-utils';
import { seedProjectImp } from '@impz/daemon/test-utils/platform/seed-project-imp';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import type { TestGuestOptions } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runLocalCommand } from '@impz/testing/stand-in/run-local-command';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildImpGuard } from '../imp-guard';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest(guest?: TestGuestOptions) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token', ...(guest && { guest }) });

  const db = harness.db;
  const dataDir = harness.dataDir;
  const url = harness.url;
  const mcp = createMcpServer({ version: '1.2.3', clock: harness.clock, killGraceMs: 50 });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  return {
    createTestImage: harness.createTestImage,
    impd: harness.impd,
    db,
    dataDir,
    stack,
    url,
    rootClient: createImpClient({ url, token: 'root-token' }),
    mcp,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test('it reads back an edited line after the guest wakes, starting at that line', async () => {
  const ctx = await setupTest({ exec: runLocalCommand });
  const directory = await mkdtemp(join(tmpdir(), 'mcp-edit-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, '-odd dir', '$(x) file.txt');

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const call = (id: number, name: string, args: Record<string, unknown>) =>
    ctx.mcp.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: { imp: 'dev', path, ...args } },
      }),
      {
        reply: ctx.reply,
        client: ctx.rootClient,
        guard: buildImpGuard({ all: true }),
        scope: 'manage',
      },
    );

  await call(1, 'imp_write', { content: 'first\nsecond\n' });
  await call(2, 'imp_edit', { old: 'second', new: 'été' });

  await ctx.rootClient.imps.sleep({ name: 'dev', waitSeconds: 25 });

  await call(3, 'imp_read', { startLine: 2 });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: `Wrote 13 bytes to ${path}.` }],
        isError: false,
      },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'text', text: `Updated ${path} (line 2).` }],
        isError: false,
      },
    },
    {
      jsonrpc: '2.0',
      id: 3,
      result: { content: [{ type: 'text', text: '2  été\nEnd of file.' }], isError: false },
    },
  ]);
});

test('it reports a directory through imp_write', async () => {
  const ctx = await setupTest({ exec: runLocalCommand });
  const path = await mkdtemp(join(tmpdir(), 'mcp-directory-'));

  onTestFinished(() => rm(path, { recursive: true, force: true }));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_write', arguments: { imp: 'dev', path, content: 'x' } },
    }),
    {
      reply: ctx.reply,
      client: ctx.rootClient,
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
            text: `could not write ${path} (exit 1): ${path} is a directory`,
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it writes a file with the path as one argument of the write script', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: {
        name: 'imp_write',
        arguments: { imp: 'dev', path: '/root/-odd dir/$(x) file.txt', content: 'héllo\n' },
      },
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
        content: [{ type: 'text', text: 'Wrote 7 bytes to /root/-odd dir/$(x) file.txt.' }],
        isError: false,
      },
    },
  ]);

  expect(guest.requests).toMatchObject([
    {
      argv: [
        '/bin/sh',
        '-c',
        expect.not.stringContaining('/root/-odd dir/$(x) file.txt'),
        'sh',
        '/root/-odd dir/$(x) file.txt',
      ],
    },
  ]);

  expect(new TextDecoder().decode(guest.files.get('/root/-odd dir/$(x) file.txt'))).toBe('héllo\n');
});

test('it reads a file with head, asking for one byte past maxBytes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/root/-odd dir/$(x) file.txt', new TextEncoder().encode('héllo\n'));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_read',
        arguments: { imp: 'dev', path: '/root/-odd dir/$(x) file.txt' },
      },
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
        content: [{ type: 'text', text: '1  héllo\nEnd of file.' }],
        isError: false,
      },
    },
  ]);

  expect(guest.requests).toMatchObject([
    { argv: ['head', '-c', String(8 * 1024 + 1), '/root/-odd dir/$(x) file.txt'] },
  ]);
});

test('it reads a file of an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  const guest = buildStubExecGuest();

  const seeded = await seedProjectImp(
    { db: ctx.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, seeded.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/etc/hosts', new TextEncoder().encode('127.0.0.1 localhost\n'));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'shop/pr-142', path: '/etc/hosts' } },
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
        content: [{ type: 'text', text: '1  127.0.0.1 localhost\nEnd of file.' }],
        isError: false,
      },
    },
  ]);
});

test('it writes bytes given as base64', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: {
        name: 'imp_write',
        arguments: { imp: 'dev', path: '/bin.dat', content: 'AP/+Cg==', encoding: 'base64' },
      },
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
        content: [{ type: 'text', text: 'Wrote 4 bytes to /bin.dat.' }],
        isError: false,
      },
    },
  ]);

  expect(guest.files.get('/bin.dat')).toStrictEqual(new Uint8Array([0, 255, 254, 10]));
});

test('it refuses to read bytes that are not UTF-8 as utf8', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/bin.dat', new Uint8Array([0, 255, 254, 10]));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/bin.dat' } },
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
            text: '/bin.dat is not valid UTF-8; read it with encoding base64',
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it reads bytes that are not UTF-8 as base64', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/bin.dat', new Uint8Array([0, 255, 254, 10]));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_read',
        arguments: { imp: 'dev', path: '/bin.dat', encoding: 'base64' },
      },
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
        content: [{ type: 'text', text: 'AP/+Cg==' }],
        isError: false,
      },
    },
  ]);
});

test('it refuses base64 content that does not decode, before anything runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: {
        name: 'imp_write',
        arguments: { imp: 'dev', path: '/x', content: 'not base64!', encoding: 'base64' },
      },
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
        content: [{ type: 'text', text: 'content is not valid base64' }],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test('it reads a file exactly maxBytes long', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/big', new Uint8Array(100).fill(97));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/big', maxBytes: 100 } },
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
        content: [{ type: 'text', text: `1  ${'a'.repeat(100)}\nEnd of file.` }],
        isError: false,
      },
    },
  ]);
});

test('it gives the next offset when a line exceeds maxBytes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/big', new Uint8Array(100).fill(97));

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/big', maxBytes: 99 } },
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
            text: `1  ${'a'.repeat(99)}\nContinue with startLine 1 and offset 99.`,
          },
        ],
        isError: false,
      },
    },
  ]);
});

test("it answers a read that fails in the guest with an isError result holding the command's stderr", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/nope' } },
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
            text: "could not read /nope (exit 1): head: cannot open '/nope' for reading: No such file or directory",
          },
        ],
        isError: true,
      },
    },
  ]);
});

test("it answers a write that fails in the guest with an isError result holding the command's stderr", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: {
        name: 'imp_write',
        arguments: { imp: 'dev', path: '/readonly/f', content: 'x' },
      },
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
            text: "could not write /readonly/f (exit 1): mkdir: can't create directory '/readonly': Read-only file system",
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it refuses a relative path before anything runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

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
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '-rf' } },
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
            text: expect.stringContaining('must be an absolute path'),
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test.each([
  ['a sleeping', 'sleep'],
  ['a stopped', 'stop'],
] as const)('it reads a file of %s imp', async (_state, transition) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/etc/hostname', new TextEncoder().encode('box\n'));

  await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/etc/hostname' } },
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
        content: [{ type: 'text', text: '1  box\nEnd of file.' }],
        isError: false,
      },
    },
  ]);
});

test.each([
  ['a sleeping', 'sleep'],
  ['a stopped', 'stop'],
] as const)('it leaves %s imp running after a read', async (_state, transition) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  guest.files.set('/etc/hostname', new TextEncoder().encode('box\n'));

  await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_read', arguments: { imp: 'dev', path: '/etc/hostname' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const imp = await ctx.rootClient.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
});
