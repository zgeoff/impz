import { expect, onTestFinished, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { RequestSchema, decodeMessageFrame } from '@impz/agent-protocol';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubBootId } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import invariant from 'tiny-invariant';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import { readImpByName } from '../rows/list-imps';
import { commitImpWrites } from '../rows/observe-imp-writes';
import { listColdBoots, writeColdBootRow, writeMovedBootRows } from './list-cold-boots';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  // assigned, not spread: the harness's parts follow a restarted impd
  return Object.assign(harness, { stack });
}

test('it lists two boots of the same millisecond in the order they were written, newest first', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const at = new Date('2026-10-02T12:00:00Z');

  await ctx.db
    .transaction()
    .execute((trx) => writeColdBootRow(trx, imp.id, { bootId: 'boot-b', cause: 'start', at }));

  await ctx.db
    .transaction()
    .execute((trx) => writeColdBootRow(trx, imp.id, { bootId: 'boot-a', cause: 'watchdog', at }));

  const boots = await listColdBoots(ctx.db, imp.id);

  expect(boots.map((boot) => boot.bootID)).toStrictEqual(['boot-a', 'boot-b']);
});

test('#writeMovedBootRows keeps the order and the times of the boots, and calls a cause that this host lacks unknown', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const boots = [
    { bootID: 'boot-b', cause: 'watchdog', atMs: 1000 },
    { bootID: 'boot-a', cause: 'eclipse', atMs: 9000 },
  ];

  await commitImpWrites(ctx.db, (trx) => writeMovedBootRows(trx, imp.id, boots));

  const kept = await listColdBoots(ctx.db, imp.id);

  expect(kept).toStrictEqual([
    { bootID: 'boot-a', cause: 'unknown', at: new Date(9000).toISOString() },
    { bootID: 'boot-b', cause: 'watchdog', at: new Date(1000).toISOString() },
  ]);
});

test('it records a create and a start after a stop as start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start', 'start']);
});

test('it records no cold boot for a wake from memory', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start']);
});

test('it records a wake that falls back to a cold boot as wake_fallback, with a new boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');

  await ctx.client.imps.wake({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);
  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['wake_fallback', 'start']);
  expect(boots[0]?.bootID).toBe(buildStubBootId(getStubPid(ctx.fake, imp)));
  expect(new Set(boots.map((boot) => boot.bootID)).size).toBe(2);
});

test('it keeps the last 4 cold boots, newest first', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  for (let restart = 0; restart < 5; restart += 1) {
    ctx.fake.queue('wake', 'fail');

    await ctx.client.imps.sleep({ name: 'dev' });
    await ctx.client.imps.wake({ name: 'dev' });
  }

  const boots = await listColdBoots(ctx.db, created.id);

  const times = boots.map((boot) => boot.at);

  expect(boots.map((boot) => boot.cause)).toStrictEqual([
    'wake_fallback',
    'wake_fallback',
    'wake_fallback',
    'wake_fallback',
  ]);

  expect(times).toStrictEqual(times.toSorted().toReversed());
});

test('it records the boot of a restore of a running imp as restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev' });

  await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['restore', 'start']);
});

test('it records the next boot of a stopped imp a restore reset as restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id });
  await ctx.client.imps.start({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['restore', 'start']);
});

test('it records the boot after impd found the VM gone as recovery, and only that boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.alive.delete(getStubPid(ctx.fake, running));

  const found = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.imps.start({ name: 'dev' });
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(found.state).toBe('stopped');
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start', 'recovery', 'start']);
});

test('it answers an attach that boots a crashed imp with NO_SESSION and its cold boots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  const vsockSocket = buildTestVmPaths(ctx.dataDir, created.id).vsockSocket;

  const guest = await startTestGuest(vsockSocket, {
    bootId: '22222222-2222-4222-8222-222222222222',
    stack: ctx.stack,
  });

  const program = await openExecStream(dialStubAgent(vsockSocket), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  invariant(program.output?.continuity === 'offsets');

  guest.writeOutput('main', 'twelve bytes');
  guest.exitProgram('main', { code: 137, signal: 9 });

  await Array.fromAsync(program.events());

  ctx.fake.alive.delete(getStubPid(ctx.fake, running));

  await ctx.client.imps.get({ name: 'dev' });

  await expect(ctx.imps.openAttach('dev', { session: 'main' })).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootID: '22222222-2222-4222-8222-222222222222',
      coldBoots: [{ cause: 'recovery' }, { cause: 'start' }],
      previous: {
        executionGeneration: program.output.executionGeneration,
        end: 12,
        exitCode: null,
      },
    },
  });
});

test('it refuses an attach without wake to a stopped imp, with its cold boots', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  await expect(ctx.imps.openAttach('dev', { session: 'main', wake: false })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', allowed: ['running'], coldBoots: [{ cause: 'start' }] },
  });
});

test('it boots nothing for an attach without wake to a stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  await expect(ctx.imps.openAttach('dev', { session: 'main', wake: false })).rejects.toThrow();

  expect(ctx.fake.boots).toHaveLength(1);
});

test('it refuses an attach without wake to a sleeping imp, and wakes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(ctx.imps.openAttach('dev', { session: 'main', wake: false })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'sleeping' },
  });

  expect(ctx.fake.wakes).toBeEmpty();
});

test('it names the cold boots in a session’s started output', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const createdAfter = new Date(Date.now());

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const createdBefore = new Date(Date.now());

  const vsockSocket = buildTestVmPaths(ctx.dataDir, created.id).vsockSocket;

  const guest = await startTestGuest(vsockSocket, {
    bootId: '22222222-2222-4222-8222-222222222222',
    stack: ctx.stack,
  });

  const program = await openExecStream(dialStubAgent(vsockSocket), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  invariant(program.output?.continuity === 'offsets');

  const executionGeneration = program.output.executionGeneration;

  guest.writeOutput('main', 'hello');

  const stream = await ctx.imps.openAttach('dev', {
    session: 'main',
    resumeFrom: { executionGeneration, offset: 2 },
  });

  ctx.stack.defer(() => {
    stream.close();
  });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(stream.output).toStrictEqual({
    continuity: 'offsets',
    bootID: '22222222-2222-4222-8222-222222222222',
    executionGeneration,
    bufferStart: 0,
    end: 5,
    offset: 2,
    prelude: 0,
    coldBoots: [
      {
        bootID: buildStubBootId(getStubPid(ctx.fake, imp)),
        cause: 'start',
        at: expect.toBeDateString(),
      },
    ],
    resume: { kind: 'exact' },
  });

  invariant(stream.output?.continuity === 'offsets');
  invariant(stream.output.coldBoots[0]);

  expect(new Date(stream.output.coldBoots[0].at)).toBeBetween(createdAfter, createdBefore);
});

test('it keeps the data of a resume error the agent sends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockSocket = buildTestVmPaths(ctx.dataDir, created.id).vsockSocket;

  const guest = await startTestGuest(vsockSocket, { stack: ctx.stack });

  const program = await openExecStream(dialStubAgent(vsockSocket), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  invariant(program.output?.continuity === 'offsets');

  guest.writeOutput('main', 'hello');

  await expect(
    ctx.imps.openAttach('dev', {
      session: 'main',
      resumeFrom: { executionGeneration: program.output.executionGeneration, offset: 9 },
    }),
  ).rejects.toMatchObject({ code: 'INVALID_RESUME', data: { end: 5, bufferStart: 0 } });
});

test('it records a VM impd adopts with a boot it has no record of as unknown', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, created.id).vsockSocket, {
    bootId: 'boot-before',
    stack: ctx.stack,
  });

  await ctx.restartImpd();

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['unknown', 'start']);
  expect(boots[0]?.bootID).toBe('boot-before');
});

test('it keeps the running VM and its boot history when the adoption ping times out', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, created.name);
  const before = await listColdBoots(ctx.db, created.id);

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, created.id).vsockSocket,
    () => {},
    {
      stack: ctx.stack,
    },
  );

  const lines = captureImpdLogs();

  invariant(typeof running?.vmId === 'string' && running.vmId.length > 0);

  await ctx.restartImpd();

  const adopted = await readImpByName(ctx.db, created.name);
  const boots = await listColdBoots(ctx.db, created.id);

  expect(agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame).op)).toStrictEqual([
    'ping',
  ]);

  expect(lines).toContain(
    'WARNING impd.imps imp=dev could not read its boot id: the agent sent no ping response within 2000 ms',
  );

  expect(adopted).toMatchObject({ state: 'running', vmId: running.vmId });
  expect(ctx.fake.readState(getStubPid(ctx.fake, running))).toBe('Running');
  expect(before).toHaveLength(1);
  expect(boots).toStrictEqual(before);
});

test('it records a memory wake into a boot impd has no record of as unknown', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const [booted] = await listColdBoots(ctx.db, created.id);

  invariant(booted);

  await ctx.db.deleteFrom('imp_cold_boots').execute();
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['unknown']);
  expect(boots[0]?.bootID).toBe(booted.bootID);
});

test('it records the next boot of a sleeping imp whose snapshot is gone as wake_fallback', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const memory = await readSleepFiles(ctx, created.id);

  invariant(memory);
  rmSync(memory.memFile);

  const found = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.imps.start({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(found.state).toBe('stopped');
  expect(boots.map((boot) => boot.cause)).toStrictEqual(['wake_fallback', 'start']);
});

test('it spends the pending cause on a boot without a boot_id, so a later boot does not inherit it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const running = await readImpByName(ctx.db, 'dev');

  invariant(typeof running?.vmId === 'string');

  ctx.fake.alive.delete(getStubPid(ctx.fake, running));

  await ctx.client.imps.get({ name: 'dev' });

  ctx.fake.setGuestBootId(false);

  await ctx.client.imps.start({ name: 'dev' });
  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.setGuestBootId(true);

  await ctx.client.imps.start({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['start', 'start']);
});
