import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import type { TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  // a test sets what the program in each session does
  const guest: { exec: TestExecHandler } = { exec: () => ({ code: 0 }) };

  onTestFinished(() => stack.disposeAsync());

  const home = await mkdtemp(join(tmpdir(), 'imp-cli-sessions-'));

  stack.defer(() => rm(home, { recursive: true, force: true }));

  const harness = await startTestImpd(stack, { guest: { exec: (run) => guest.exec(run) } });

  return {
    stack,
    guest,
    home,
    impd: harness.impd,
    fake: harness.fake,
    config: harness.config,
    advance: harness.advance,
    createTestImage: harness.createTestImage,
    client: createImpClient({ url: harness.url, token: TEST_TOKEN }),
    env: { IMP_URL: harness.url, IMP_TOKEN: TEST_TOKEN },
  };
}

test('it prints the usage of sessions kill with too few arguments instead of listing', async () => {
  const result = await runCLIInProcess({
    args: ['sessions', 'kill', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: usage: impz sessions kill <name> <session>\n',
    code: 2,
  });
});

test('it lists the detached session of a sleeping imp without waking it', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const main = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'main' });
  const started = await main.started;

  main.close();

  await ctx.client.imps.sleep({ name: 'box' });

  const result = await runCLIInProcess({ args: ['sessions', 'box', '--json'], env: ctx.env });
  const imp = await ctx.client.imps.get({ name: 'box' });

  const listed: unknown = JSON.parse(result.stdout);

  expect(listed).toStrictEqual([
    {
      name: 'main',
      pid: started.pid,
      argv: ['sh'],
      state: 'running',
      attached: false,
      cols: 80,
      rows: 24,
      startedAt: expect.toBeDateString(),
      continuity: 'offsets',
      executionGeneration: expect.toBeString(),
      bootId: expect.toBeString(),
      end: 0,
      endObservedAt: expect.toBeDateString(),
    },
  ]);

  expect(imp.state).toBe('sleeping');
  expect(ctx.fake.wakes).toBeEmpty();
});

test('it gives a session the size of the terminal that attaches', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.onResize((size) => {
      run.stdout.write(`${String(size.cols)} by ${String(size.rows)}`);
    });

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const main = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await main.started;

  main.close();

  const seen = { text: '' };

  // the CLI reads the size of its own terminal, so it needs a real one
  const attached = Bun.spawn(['bun', join(import.meta.dir, '..', 'main.ts'), 'attach', 'box'], {
    env: { PATH: process.env['PATH'] ?? '', HOME: ctx.home, TERM: 'xterm', ...ctx.env },
    terminal: {
      cols: 100,
      rows: 30,
      data: (_terminal, bytes) => {
        seen.text += new TextDecoder().decode(bytes);
      },
    },
  });

  ctx.stack.defer(async () => {
    attached.kill('SIGKILL');

    await attached.exited;

    attached.terminal?.close();
  });

  await waitFor(() => {
    expect(seen.text).toInclude('100 by 30');
  });

  const sessions = await ctx.client.sessions.list({ name: 'box' });

  expect(
    sessions.map((session) => [session.name, session.attached, session.cols, session.rows]),
  ).toStrictEqual([['main', true, 100, 30]]);
});

test('it kills the named session and leaves the others running', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const main = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'main' });
  const busy = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'busy' });

  await Promise.all([main.started, busy.started]);

  const result = await runCLIInProcess({
    args: ['sessions', 'kill', 'box', 'busy'],
    env: ctx.env,
  });

  const sessions = await ctx.client.sessions.list({ name: 'box' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(sessions.map((session) => [session.name, session.state])).toStrictEqual([
    ['main', 'running'],
  ]);
});

test('it lets the imp sleep when idle after it kills a session', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const busy = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'busy' });

  await busy.started;
  await runCLIInProcess({ args: ['sessions', 'kill', 'box', 'busy'], env: ctx.env });

  // the end of the killed session's connection reaches impd later, and counts as activity
  const imp = await waitFor(async () => {
    ctx.advance(ctx.config.idleTimeoutS * 1000);

    await ctx.impd.idle.runCheck();

    const found = await ctx.client.imps.get({ name: 'box' });

    expect(found.state).toBe('sleeping');

    return found;
  });

  expect(imp.sessions).toBe(0);
});
