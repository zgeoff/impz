import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { buildStubExecGuest, readImpByName, startStubExecAgent } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // the subprocess's own HOME, so no run reads the developer's config
  const home = await mkdtemp(join(tmpdir(), 'mcp-stdio-home-'));

  stack.defer(() => rm(home, { recursive: true, force: true }));

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  const url = harness.url;

  return {
    createTestImage: harness.createTestImage,
    db: harness.db,
    dataDir: harness.dataDir,
    home,
    url,
    main: join(import.meta.dir, '..', 'main.ts'),
    client: createImpClient({ url, token: 'root-token' }),
    stack,
  };
}

test('it answers initialize over stdio, and nothing for a notification', async () => {
  const ctx = await setupTest();

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--prefix', 'agent-'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = new Response(subprocess.stdout).text();

  await subprocess.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
  );

  await subprocess.stdin.end();

  const code = await subprocess.exited;
  const text = await stdout;

  const messages = text
    .trimEnd()
    .split('\n')
    .map((line): unknown => JSON.parse(line));

  expect(code).toBe(0);

  expect(messages).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'imp', title: 'imp', version: expect.any(String) },
        instructions: expect.stringContaining('imps named agent-*'),
      },
    },
  ]);
});

test('it lists its tools over stdio', async () => {
  const ctx = await setupTest();

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--prefix', 'agent-'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = new Response(subprocess.stdout).text();

  await subprocess.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`,
  );

  await subprocess.stdin.end();

  const code = await subprocess.exited;
  const text = await stdout;

  const [listed] = text.split('\n');

  invariant(listed !== undefined);

  expect(code).toBe(0);

  expect(JSON.parse(listed)).toMatchObject({
    id: 2,
    result: { tools: expect.toIncludeAllPartialMembers([{ name: 'imp_exec' }]) },
  });
});

test('it answers an unknown method over stdio with method not found', async () => {
  const ctx = await setupTest();

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--prefix', 'agent-'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = new Response(subprocess.stdout).text();

  await subprocess.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'prompts/list' })}\n`,
  );

  await subprocess.stdin.end();

  const code = await subprocess.exited;
  const text = await stdout;

  expect(code).toBe(0);

  expect(text).toBe(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32_601, message: 'unknown method: prompts/list' },
    })}\n`,
  );
});

test('it creates an imp through impd over stdio', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--prefix', 'agent-'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = { text: '' };

  ignoreRejection(
    (async () => {
      for await (const chunk of subprocess.stdout.pipeThrough(new TextDecoderStream())) {
        stdout.text += chunk;
      }
    })(),
    'the test asserts on the text read so far',
  );

  await subprocess.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { name: 'agent-a', image: 'ubuntu' } },
    })}\n`,
  );

  // the call stops when the input ends, so the input ends once it answers
  const answer = await waitFor(() => {
    const [line, rest] = stdout.text.split('\n');

    invariant(rest !== undefined);

    return line ?? '';
  });

  await subprocess.stdin.end();

  const imps = await ctx.client.imps.list();

  expect(JSON.parse(answer)).toMatchObject({
    id: 3,
    result: {
      isError: false,
      content: [{ type: 'text', text: expect.stringContaining('Created agent-a (running)') }],
    },
  });

  expect(imps.map((imp) => imp.name)).toStrictEqual(['agent-a']);
});

test('it runs a command in the guest over stdio', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'agent-a' });

  const record = await readImpByName(ctx.db, 'agent-a');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--prefix', 'agent-'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = { text: '' };

  ignoreRejection(
    (async () => {
      for await (const chunk of subprocess.stdout.pipeThrough(new TextDecoderStream())) {
        stdout.text += chunk;
      }
    })(),
    'the test asserts on the text read so far',
  );

  await subprocess.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'agent-a', command: 'echo from the guest' } },
    })}\n`,
  );

  // the call stops when the input ends, so the input ends once it answers
  const answer = await waitFor(() => {
    const [line, rest] = stdout.text.split('\n');

    invariant(rest !== undefined);

    return line ?? '';
  });

  await subprocess.stdin.end();

  expect(JSON.parse(answer)).toMatchObject({
    id: 4,
    result: { content: [{ type: 'text', text: '<output>from the guest\n</output>' }] },
  });
});

test('it runs a command, reads the rest of its output and stops it over stdio', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const talked = Promise.withResolvers<void>();
  const guest = buildStubExecGuest({ wait: () => talked.promise });

  await createReadyImp(ctx.client, { name: 'box' });

  const record = await readImpByName(ctx.db, 'box');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--allow', 'box'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = { text: '' };

  ignoreRejection(
    (async () => {
      for await (const chunk of subprocess.stdout.pipeThrough(new TextDecoderStream())) {
        stdout.text += chunk;
      }
    })(),
    'the test asserts on the text read so far',
  );

  const sent = { count: 0 };

  const callTool = async (name: string, args: object): Promise<string> => {
    const id = sent.count;

    sent.count += 1;

    await subprocess.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      })}\n`,
    );

    return waitFor(() => {
      const line = stdout.text.split('\n')[id];

      invariant(line !== undefined && line.endsWith('}'));

      return line;
    });
  };

  const opening = await callTool('imp_exec', { imp: 'box', command: 'talk 1', waitSeconds: 0 });

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(opening)?.groups?.['id'];

  invariant(command !== undefined);

  const printed = [opening];

  const waitForOutput = (line: string) =>
    waitFor(async () => {
      const output = await callTool('imp_output', { command, waitSeconds: 0 });

      printed.push(output);

      expect(printed.join('')).toContain(line);
    });

  await waitForOutput('first');

  talked.resolve();

  await waitForOutput('rest');

  const last = await callTool('imp_stop', { command });

  expect(printed.join('').match(/first|rest/gu)).toStrictEqual(['first', 'rest']);
  expect(last).toContain('"text":"Stopped."');
  expect(guest.signals).toStrictEqual(['talk 1:15']);
});

test('it stops a command still running in the guest when the client goes away', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.client, { name: 'box' });

  const record = await readImpByName(ctx.db, 'box');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp', '--allow', 'box'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.home,
      IMP_URL: ctx.url,
      IMP_TOKEN: 'root-token',
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const stdout = new Response(subprocess.stdout).text();

  await subprocess.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'box', command: 'sleepy' } },
    })}\n`,
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  await subprocess.stdin.end();

  const code = await subprocess.exited;

  await waitFor(() => {
    invariant(guest.signals[0] !== undefined);
  });

  const text = await stdout;

  expect(code).toBe(0);
  expect(guest.signals).toStrictEqual(['sleepy:15']);
  expect(text).toBe('');
});

test('it exits 2 without a guard and says how to choose one', async () => {
  const ctx = await setupTest();

  const subprocess = Bun.spawn(['bun', ctx.main, 'mcp'], {
    env: { PATH: process.env['PATH'] ?? '', HOME: ctx.home, IMP_URL: 'http://127.0.0.1:1' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  ctx.stack.defer(async () => {
    subprocess.kill();

    await subprocess.exited;
  });

  const [code, stderr] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stderr).text(),
  ]);

  expect(code).toBe(2);

  expect(stderr).toBe(
    '{"error":{"kind":"usage","message":"choose the imps this server may touch: --prefix, --allow or --all"}}\n',
  );
});
