import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockNewImage,
  createGenerationLog,
  createImage,
  seedSessionLogFolder,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import type { TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  // a test sets what the program in each session does
  const guest: { exec: TestExecHandler } = { exec: () => ({ code: 0 }) };

  onTestFinished(() => stack.disposeAsync());

  const home = await mkdtemp(join(tmpdir(), 'imp-cli-sessions-'));

  stack.defer(() => rm(home, { recursive: true, force: true }));

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, {
    rootToken,
    guest: { exec: (run) => guest.exec(run) },
  });

  return {
    stack,
    guest,
    home,
    impd: harness.impd,
    fake: harness.fake,
    config: harness.config,
    advance: harness.advance,
    dataDir: harness.dataDir,
    db: harness.db,
    createTestImage: harness.createTestImage,
    createLogFolder: (impID: string) =>
      seedSessionLogFolder(harness.db, { dataDir: harness.dataDir, impID }),
    sendRequest: (request: Request) => harness.impd.api.app.handle(request),
    client: createImpClient({ url: harness.url, token: rootToken }),
    rootToken,
    env: { IMP_URL: harness.url, IMP_TOKEN: rootToken },
  };
}

test('it writes the newest log to stdout and the bytes the log lost to stderr', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const generation = 'c'.repeat(32);

  const folder = await ctx.createLogFolder(imp.id);

  const log = await createGenerationLog(
    {
      directory: join(folder, generation),
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  log.setOrigin(4);

  await log.append(new TextEncoder().encode('abcdef'));
  await log.finish({ end: 10, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'dev', 'main'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: 'abcdef',
    stderr: `impz: generation ${generation}\nimpz: bytes 0 to 4 are not in the log\n`,
    code: 0,
  });
});

test('it reads a named generation from the --from offset', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const generation = 'c'.repeat(32);

  const folder = await ctx.createLogFolder(imp.id);

  const log = await createGenerationLog(
    {
      directory: join(folder, generation),
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  log.setOrigin(4);

  await log.append(new TextEncoder().encode('abcdef'));
  await log.finish({ end: 10, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'dev', 'main', generation, '--from', '6'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({ stdout: 'cdef', stderr: '', code: 0 });
});

test('it refuses a --from that is not a whole number of bytes', async () => {
  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'dev', 'main', '--from=-1'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: '{"error":{"kind":"usage","message":"--from must be at least 0, not -1"}}\n',
    code: 2,
  });
});

test.each([
  ['read-log with no session', ['sessions', 'read-log', 'dev'], 'missing SESSION (see --help)'],
  [
    'read-log with a fourth positional',
    ['sessions', 'read-log', 'dev', 'main', 'c', 'd'],
    'unexpected argument d for sessions read-log (see --help)',
  ],
  ['logs with no name', ['sessions', 'logs'], 'missing NAME (see --help)'],
  [
    'logs with a third positional',
    ['sessions', 'logs', 'dev', 'main', 'c'],
    'unexpected argument c for sessions logs (see --help)',
  ],
  ['remove-log with no name', ['sessions', 'remove-log'], 'missing NAME (see --help)'],
  [
    'remove-log with a fourth positional',
    ['sessions', 'remove-log', 'dev', 'main', 'c', 'd'],
    'unexpected argument d for sessions remove-log (see --help)',
  ],
])('it refuses %s as a usage error', async (_case, args, message) => {
  const result = await runCLIInProcess({
    args: [...args, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: `impz: ${message}\n`, code: 2 });
});

test('it says the imp has no log of a session that never logged', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'dev', 'main'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"NOT_FOUND","message":"imp dev has no log of session main"}}\n',
    code: 1,
  });
});

test('it lists the logs of an imp as JSON', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const generation = 'c'.repeat(32);

  const folder = await ctx.createLogFolder(imp.id);

  const log = await createGenerationLog(
    {
      directory: join(folder, generation),
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  log.setOrigin(4);

  await log.append(new TextEncoder().encode('abcdef'));
  await log.finish({ end: 10, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'logs', 'dev'],
    env: ctx.env,
  });

  const listed: unknown = JSON.parse(result.stdout);

  expect(listed).toStrictEqual([
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      state: 'ended',
      logStart: 4,
      logEnd: 10,
      bytes: 6,
      end: 10,
      exitCode: 0,
      complete: false,
      startedAt: '2026-10-04T00:00:00.000Z',
      endedAt: '2026-10-04T00:00:00.000Z',
    },
  ]);
});

test('it deletes the logs of the session it names', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const generation = 'c'.repeat(32);

  const folder = await ctx.createLogFolder(imp.id);

  const directory = join(folder, generation);

  const log = await createGenerationLog(
    {
      directory,
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  await log.append(new TextEncoder().encode('abcdef'));
  await log.finish({ end: 6, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'remove-log', 'dev', 'main', '--human'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: 'removed 1 session logs of dev\n',
    stderr: '',
    code: 0,
  });

  expect(existsSync(directory)).toBe(false);
});

test('it never deletes the logs of another session or another imp', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const dev = await createReadyImp(ctx.client, { name: 'dev' });
  const web = await createReadyImp(ctx.client, { name: 'web' });
  const devFolder = await ctx.createLogFolder(dev.id);
  const webFolder = await ctx.createLogFolder(web.id);

  const named = join(devFolder, 'c'.repeat(32));

  const namedLog = await createGenerationLog(
    {
      directory: named,
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: 'c'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  await namedLog.append(new TextEncoder().encode('abcdef'));
  await namedLog.finish({ end: 6, exitCode: 0 });

  const otherSession = join(devFolder, 'd'.repeat(32));

  const otherSessionLog = await createGenerationLog(
    {
      directory: otherSession,
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'work',
      executionGeneration: 'd'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  await otherSessionLog.append(new TextEncoder().encode('abcdef'));
  await otherSessionLog.finish({ end: 6, exitCode: 0 });

  const otherImp = join(webFolder, 'e'.repeat(32));

  const otherImpLog = await createGenerationLog(
    {
      directory: otherImp,
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: 'e'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  await otherImpLog.append(new TextEncoder().encode('abcdef'));
  await otherImpLog.finish({ end: 6, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'remove-log', 'dev', 'main', '--human'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: 'removed 1 session logs of dev\n',
    stderr: '',
    code: 0,
  });

  expect([existsSync(named), existsSync(otherSession), existsSync(otherImp)]).toStrictEqual([
    false,
    true,
    true,
  ]);
});

test('it refuses to read a log from an impd from before sessionLog, before any read', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['sessionLog'],
  });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'dev', 'main'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"MISSING_FEATURE","message":"this impd has no session logs and would read no log; nothing was changed. Upgrade impd, or use an older imp CLI"}}\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it refuses sessions kill with no session as a usage error', async () => {
  const result = await runCLIInProcess({
    args: ['sessions', 'kill', 'box', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: missing SESSION (see --help)\n',
    code: 2,
  });
});

test('it prints the count of logs it removes as one line of JSON', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['sessions', 'remove-log', 'dev'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({ stdout: '{"deleted":0}\n', stderr: '', code: 0 });
});

test('it lists the logs of an imp as a table with --human', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const generation = 'c'.repeat(32);

  const folder = await ctx.createLogFolder(imp.id);

  const log = await createGenerationLog(
    {
      directory: join(folder, generation),
      segmentBytes: 64,
      maxBytes: 128,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => Date.UTC(2026, 9, 4),
    },
    {
      session: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  await log.append(new TextEncoder().encode('abcdef'));
  await log.finish({ end: 6, exitCode: 0 });

  const result = await runCLIInProcess({
    args: ['sessions', 'logs', 'dev', '--human'],
    env: ctx.env,
  });

  const [header, row] = result.stdout.split('\n');

  expect(header).toStartWith('SESSION');
  expect(row).toInclude(generation);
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

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const result = await runCLIInProcess({ args: ['sessions', 'list', 'box'], env: ctx.env });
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
  const attached = Bun.spawn(
    ['bun', join(import.meta.dir, '..', 'main.ts'), 'sessions', 'attach', 'box'],
    {
      env: { PATH: process.env['PATH'] ?? '', HOME: ctx.home, TERM: 'xterm', ...ctx.env },
      terminal: {
        cols: 100,
        rows: 30,
        data: (_terminal, bytes) => {
          seen.text += new TextDecoder().decode(bytes);
        },
      },
    },
  );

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
    args: ['sessions', 'kill', 'box', 'busy', '--human'],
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
  await runCLIInProcess({ args: ['sessions', 'kill', 'box', 'busy', '--human'], env: ctx.env });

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

test('it writes the whole log of a session that ran through a sleep of its imp', async () => {
  const prefix = 'x'.repeat(1_048_576);
  const tail = 'y'.repeat(1000);
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write(prefix);

    await picked.promise;

    run.stdout.write(tail);

    return { code: 7 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const exec = await ctx.client.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await exec.started;

  exec.close();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([prefix.length]);
  });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });
  await ctx.client.imps.wake({ name: 'box', waitSeconds: 25 });

  picked.resolve();

  // impd goes on with the log of a woken imp when it next looks at the imp's sessions
  const log = await waitFor(async () => {
    await ctx.client.sessions.list({ name: 'box' });

    const [newest] = await ctx.client.sessions.logs({ name: 'box' });

    expect(newest?.state).toBe('ended');

    return newest;
  });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'box', 'out'],
    env: ctx.env,
  });

  const suffix = await runCLIInProcess({
    args: ['sessions', 'read-log', 'box', 'out', '--from', String(prefix.length)],
    env: ctx.env,
  });

  expect(log).toMatchObject({
    logStart: 0,
    logEnd: prefix.length + tail.length,
    end: prefix.length + tail.length,
    exitCode: 7,
    complete: true,
  });

  expect(suffix).toStrictEqual({ stdout: tail, stderr: result.stderr, code: 0 });

  expect(result).toStrictEqual({
    stdout: prefix + tail,
    stderr: `impz: generation ${String(log?.executionGeneration)}\n`,
    code: 0,
  });
});

test('it reads the log of a stopped imp from an offset without starting the imp', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums quinces');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([13]);
  });

  picked.resolve();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.state)).toStrictEqual(['ended']);
  });

  await ctx.client.imps.stop({ name: 'box', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'box', 'out', '--from', '6'],
    env: ctx.env,
  });

  const imp = await ctx.client.imps.get({ name: 'box' });

  expect(result).toStrictEqual({
    stdout: 'quinces',
    stderr: expect.stringMatching(/^impz: generation [0-9a-f]{32}\n$/u),
    code: 0,
  });

  expect(imp.state).toBe('stopped');
  expect(ctx.fake.boots).toHaveLength(1);
});

test('it reads a log from before a restore of its imp', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums quinces');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([13]);
  });

  picked.resolve();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.state)).toStrictEqual(['ended']);
  });

  await ctx.client.checkpoints.create({ name: 'box', label: 'before', waitSeconds: 25 });
  await ctx.client.checkpoints.restore({ name: 'box', checkpoint: 'before', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'box', 'out'],
    env: ctx.env,
  });

  const logs = await ctx.client.sessions.logs({ name: 'box' });

  expect(result).toStrictEqual({
    stdout: 'plums quinces',
    stderr: expect.stringMatching(/^impz: generation [0-9a-f]{32}\n$/u),
    code: 0,
  });

  expect(logs).toMatchObject([{ session: 'out', complete: true, logEnd: 13, exitCode: 0 }]);
});

test('it lists no log of a session started without one', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums');

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const plain = await ctx.client.openExec('box', ['harvest'], { tty: true, session: 'plain' });
  const started = await plain.started;

  // a log of the plain session would be there by the time a later session's log has its output
  await ctx.client.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box', session: 'out' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([5]);
  });

  const result = await runCLIInProcess({
    args: ['sessions', 'logs', 'box'],
    env: ctx.env,
  });

  const listed: unknown = JSON.parse(result.stdout);

  expect(started.output).not.toHaveProperty('log');
  expect(listed).toStrictEqual([expect.objectContaining({ session: 'out' })]);
});

test('it deletes every log of an imp when remove-log names no session', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.openExec('box', ['harvest'], { tty: true, session: 'first', log: true });
  await ctx.client.openExec('box', ['harvest'], { tty: true, session: 'second', log: true });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([5, 5]);
  });

  picked.resolve();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.state)).toStrictEqual(['ended', 'ended']);
  });

  const result = await runCLIInProcess({
    args: ['sessions', 'remove-log', 'box', '--human'],
    env: ctx.env,
  });

  const logs = await ctx.client.sessions.logs({ name: 'box' });

  expect(result).toStrictEqual({ stdout: 'removed 2 session logs of box\n', stderr: '', code: 0 });
  expect(logs).toStrictEqual([]);
});

test('it exits 1 for a log that remove-log deleted', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([5]);
  });

  picked.resolve();

  const generation = await waitFor(async () => {
    const [newest] = await ctx.client.sessions.logs({ name: 'box' });

    expect(newest?.state).toBe('ended');

    return String(newest?.executionGeneration);
  });

  await runCLIInProcess({ args: ['sessions', 'remove-log', 'box', '--human'], env: ctx.env });

  const result = await runCLIInProcess({
    args: ['sessions', 'read-log', 'box', 'out', generation],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.toInclude(`no log of session out generation ${generation}`),
    code: 1,
  });
});
