import { expect, onTestFinished, test } from 'bun:test';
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
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  const client = createImpClient({
    url: 'http://impd.test',
    token: rootToken,
    fetch: sendRequest,
  });

  return {
    stack,
    dataDir: harness.dataDir,
    db: harness.db,
    sendRequest,
    client,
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
