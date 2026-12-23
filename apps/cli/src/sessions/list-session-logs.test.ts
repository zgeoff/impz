import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildImpPaths,
  buildMockNewImage,
  createGenerationLog,
  createImage,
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

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, {
    rootToken,
    guest: { exec: (run) => guest.exec(run) },
  });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: rootToken,
    fetch: sendRequest,
  });

  return {
    stack,
    guest,
    dataDir: harness.dataDir,
    db: harness.db,
    sendRequest,
    client,

    // an exec needs the real socket, which the in-process client can't reach
    execClient: createImpClient({ url: harness.url, token: rootToken }),
    createTestImage: harness.createTestImage,
    fake: harness.fake,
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

  const log = await createGenerationLog(
    {
      directory: join(buildImpPaths(ctx.dataDir, imp.id).sessionLogsDir, generation),
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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

  const result = await runCLIInProcess({ args: ['sessions', 'log', 'dev', 'main'], env: ctx.env });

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

  const log = await createGenerationLog(
    {
      directory: join(buildImpPaths(ctx.dataDir, imp.id).sessionLogsDir, generation),
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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
    args: ['sessions', 'log', 'dev', 'main', generation, '--from', '6'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({ stdout: 'cdef', stderr: '', code: 0 });
});

test('it refuses a --from that is not a whole number of bytes', async () => {
  const result = await runCLIInProcess({
    args: ['sessions', 'log', 'dev', 'main', '--from=-1'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --from must be at least 0, not -1\n',
    code: 2,
  });
});

test.each([
  [
    'log with no session',
    ['sessions', 'log', 'dev'],
    'usage: impz sessions log <name> <session> [generation] [--from <offset>]',
  ],
  [
    'log with a fourth positional',
    ['sessions', 'log', 'dev', 'main', 'c', 'd'],
    'usage: impz sessions log <name> <session> [generation] [--from <offset>]',
  ],
  ['logs with no name', ['sessions', 'logs'], 'usage: impz sessions logs <name> [session]'],
  [
    'logs with a third positional',
    ['sessions', 'logs', 'dev', 'main', 'c'],
    'usage: impz sessions logs <name> [session]',
  ],
  [
    'log-rm with no name',
    ['sessions', 'log-rm'],
    'usage: impz sessions log-rm <name> [session] [generation]',
  ],
  [
    'log-rm with a fourth positional',
    ['sessions', 'log-rm', 'dev', 'main', 'c', 'd'],
    'usage: impz sessions log-rm <name> [session] [generation]',
  ],
])('it prints the usage for %s', async (_case, args, usage) => {
  const result = await runCLIInProcess({ args, env: { IMP_URL: 'http://127.0.0.1:1' } });

  expect(result).toStrictEqual({ stdout: '', stderr: `impz: ${usage}\n`, code: 2 });
});

test('it says the imp has no log of a session that never logged', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await runCLIInProcess({ args: ['sessions', 'log', 'dev', 'main'], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: imp dev has no log of session main\n',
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

  const log = await createGenerationLog(
    {
      directory: join(buildImpPaths(ctx.dataDir, imp.id).sessionLogsDir, generation),
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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
    args: ['sessions', 'logs', 'dev', '--json'],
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
  const directory = join(buildImpPaths(ctx.dataDir, imp.id).sessionLogsDir, generation);

  const log = await createGenerationLog(
    {
      directory,
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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
    args: ['sessions', 'log-rm', 'dev', 'main'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: 'deleted 1 session logs of dev\n',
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

  const named = join(buildImpPaths(ctx.dataDir, dev.id).sessionLogsDir, 'c'.repeat(32));

  const namedLog = await createGenerationLog(
    {
      directory: named,
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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

  const otherSession = join(buildImpPaths(ctx.dataDir, dev.id).sessionLogsDir, 'd'.repeat(32));

  const otherSessionLog = await createGenerationLog(
    {
      directory: otherSession,
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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

  const otherImp = join(buildImpPaths(ctx.dataDir, web.id).sessionLogsDir, 'e'.repeat(32));

  const otherImpLog = await createGenerationLog(
    {
      directory: otherImp,
      segmentBytes: 64,
      maxBytes: 128,
      requireRoom: () => Promise.resolve(),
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
    args: ['sessions', 'log-rm', 'dev', 'main'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: 'deleted 1 session logs of dev\n',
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
    args: ['sessions', 'log', 'dev', 'main'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no session logs and would read no log; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it writes the whole log of a session that ran through a sleep of its imp', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums ');

    await picked.promise;

    run.stdout.write('quinces');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const exec = await ctx.execClient.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await exec.started;

  exec.close();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([6]);
  });

  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });

  picked.resolve();

  // impd goes on with the log of a woken imp when it next looks at the imp's sessions
  const log = await waitFor(async () => {
    await ctx.client.sessions.list({ name: 'box' });

    const [newest] = await ctx.client.sessions.logs({ name: 'box' });

    expect(newest?.state).toBe('ended');

    return newest;
  });

  const result = await runCLIInProcess({ args: ['sessions', 'log', 'box', 'out'], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: 'plums quinces',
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

  await ctx.execClient.openExec('box', ['harvest'], {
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

  await ctx.client.imps.stop({ name: 'box' });

  const result = await runCLIInProcess({
    args: ['sessions', 'log', 'box', 'out', '--from', '6'],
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

  await ctx.execClient.openExec('box', ['harvest'], {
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

  await ctx.client.checkpoints.create({ name: 'box', label: 'before' });
  await ctx.client.checkpoints.restore({ name: 'box', checkpoint: 'before' });

  const result = await runCLIInProcess({ args: ['sessions', 'log', 'box', 'out'], env: ctx.env });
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

  const plain = await ctx.execClient.openExec('box', ['harvest'], { tty: true, session: 'plain' });
  const started = await plain.started;

  // a log of the plain session would be there by the time a later session's log has its output
  await ctx.execClient.openExec('box', ['harvest'], {
    tty: true,
    session: 'out',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box', session: 'out' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([5]);
  });

  const result = await runCLIInProcess({
    args: ['sessions', 'logs', 'box', '--json'],
    env: ctx.env,
  });

  const listed: unknown = JSON.parse(result.stdout);

  expect(started.output).not.toHaveProperty('log');
  expect(listed).toStrictEqual([expect.objectContaining({ session: 'out' })]);
});

test('it deletes every log of an imp when log-rm names no session', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.execClient.openExec('box', ['harvest'], { tty: true, session: 'first', log: true });
  await ctx.execClient.openExec('box', ['harvest'], { tty: true, session: 'second', log: true });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.logEnd)).toStrictEqual([5, 5]);
  });

  picked.resolve();

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'box' });

    expect(logs.map((log) => log.state)).toStrictEqual(['ended', 'ended']);
  });

  const result = await runCLIInProcess({ args: ['sessions', 'log-rm', 'box'], env: ctx.env });
  const logs = await ctx.client.sessions.logs({ name: 'box' });

  expect(result).toStrictEqual({ stdout: 'deleted 2 session logs of box\n', stderr: '', code: 0 });
  expect(logs).toStrictEqual([]);
});

test('it exits 1 for a log that log-rm deleted', async () => {
  const picked = Promise.withResolvers<void>();

  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('plums');

    await picked.promise;

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.execClient.openExec('box', ['harvest'], {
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

  await runCLIInProcess({ args: ['sessions', 'log-rm', 'box'], env: ctx.env });

  const result = await runCLIInProcess({
    args: ['sessions', 'log', 'box', 'out', generation],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.toInclude(`no log of session out generation ${generation}`),
    code: 1,
  });
});
