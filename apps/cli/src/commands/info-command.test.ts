import { expect, onTestFinished, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemInfoSchema } from '@impz/api';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { requireAnswer } from '@impz/daemon/test-utils/core/require-answer';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { writeHostConfig } from '../config/read-host-config';
import { readJsonOutput } from '../test-utils/read-json-output';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-info-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { home: { HOME: directory, XDG_CONFIG_HOME: directory }, stack };
}

test('it shows an awake imp’s inner container as down, with its restarts and last error', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const imp = await createReadyImp(box.client, { name: 'web' });

  await startTestGuest(buildTestVmPaths(box.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3, lastError: 'start inner init: exit status 1' },
    stack: ctx.stack,
  });

  await box.runIdleCheck();

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['get', 'web', '--human'], env: ctx.home });

  expect(shown.code).toBe(0);

  expect(shown.stdout.split('\n')).toIncludeAllMembers([
    'name        web',
    'state       running',
    'container   down',
    'restarts    3',
    'last error  start inner init: exit status 1',
  ]);
});

test('it shows an imp’s inner container as unknown before its agent answered', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'web' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['get', 'web', '--human'], env: ctx.home });

  expect(shown.stdout.split('\n')).toContain('container   unknown');
  expect(shown.stdout).not.toInclude('restarts');
});

test('it shows impd itself without a name', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect(shown.stdout).toStartWith('version     ');
});

test('it shows each warning of the host on a line of its own', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: { IMP_DISK_RESERVE_GIB: '1000000' } });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  const lines = shown.stdout.split('\n').filter((line) => line.startsWith('warning'));

  expect(lines).toStrictEqual([
    'warning     DISK_LOW: little disk space is left; run `impz system gc`, or remove checkpoints and images',
  ]);
});

test('it shows none bad on the artifacts line while every disk file is there', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('pv-base');

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect(shown.stdout.split('\n')).toContain('artifacts   none bad');
});

test('it lists the artifacts whose disk file is gone on the artifacts line', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('pv-base');

  rmSync(join(box.dataDir, 'images', 'pv-base', 'rootfs.ext4'));

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect(shown.stdout.split('\n')).toContain('artifacts   1 bad: image pv-base (disk missing)');
});

test('it counts a missing private backup disk in the host check', async () => {
  const ctx = await setupTest();

  const token = 'test-backup-operator';

  const box = await startTestImpd(ctx.stack, { rootToken: token });

  await box.createTestImage('base');

  const maple = await box.imps.createImp({ name: 'maple', start: false });

  const work = box.impd.backupWork;

  const disk = await box.imps.withImp({ id: maple.id, by: 'impd' }, (imp) =>
    box.impd.copyWork.captureDisk(imp, {
      id: 'bk-maple',
      kind: 'backup',
      disk: 'best-effort',
      holds: [{ holder: work.runHold.holder, label: null }],
      principal: 'impd',
    }),
  );

  const diskPath = await box.storage.openPart(requireAnswer(disk).storageKey, 'disk');

  rmSync(diskPath);

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect({
    code: shown.code,
    artifacts: shown.stdout.split('\n').find((line) => line.startsWith('artifacts')),
    stderr: shown.stderr,
  }).toStrictEqual({ code: 0, artifacts: 'artifacts   1 bad', stderr: '' });
});

test('it prints the bad artifacts as impd answers them in its JSON output', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const image = await box.createTestImage('pv-base');

  rmSync(join(box.dataDir, 'images', 'pv-base', 'rootfs.ext4'));

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info'], env: ctx.home });

  expect(SystemInfoSchema.parse(JSON.parse(shown.stdout)).artifacts).toStrictEqual({
    bad: [
      {
        id: image.id,
        kind: 'image',
        name: 'pv-base',
        parts: [{ part: 'disk', problem: 'missing' }],
      },
    ],
    badCount: 1,
  });
});

test('it prints impd’s JSON output in the shape of the committed schema', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info'], env: ctx.home });

  expect(shown.code).toBe(0);
  expect(readJsonOutput('info', shown.stdout).data).toStrictEqual(JSON.parse(shown.stdout));
});

test('it prints the RAM kept for priority imps in impd’s JSON output', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: { IMP_PRIORITY_RAM_MIB: '1024', IMP_PRIORITY_IMPS: 'chat-*' },
  });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const info = await box.client.system.info();
  const shown = await runCLIInProcess({ args: ['info'], env: ctx.home });

  expect(JSON.parse(shown.stdout)).toStrictEqual({
    ...info,
    ramPriorityKeptMib: 1024,
  });
});

test('it shows the RAM kept for priority imps on impd’s ram line', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: { IMP_PRIORITY_RAM_MIB: '1024', IMP_PRIORITY_IMPS: 'chat-*' },
  });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect(shown.stdout).toInclude(', 1024 kept for priority imps)');
});

test('it leaves the RAM kept for priority imps off impd’s ram line when none is kept', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['info', '--human'], env: ctx.home });

  expect(shown.stdout).not.toInclude('kept for priority imps');
});

test('it prints an imp’s JSON output in the shape of the committed schema', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'web' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const shown = await runCLIInProcess({ args: ['get', 'web'], env: ctx.home });

  expect(shown.code).toBe(0);
  expect(readJsonOutput('get', shown.stdout).data).toStrictEqual(JSON.parse(shown.stdout));
});
