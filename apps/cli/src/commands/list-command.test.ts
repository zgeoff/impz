import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONSOLE_SHELL } from '@impz/client';
import {
  buildImagePaths,
  buildMockNewImage,
  buildMockNewImp,
  createHeldMove,
  createImage,
  createImp,
  readImpByName,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { seedServicePort } from '@impz/daemon/test-utils/platform/seed-service-port';
import { buildStubCpuCgroups } from '@impz/daemon/test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { readSleepMeta } from '@impz/daemon/test-utils/vm/read-sleep-meta';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runLocalCommand } from '@impz/testing/stand-in/run-local-command';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { writeHostConfig } from '../config/read-host-config';
import { readJsonOutput } from '../test-utils/read-json-output';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';
import { startStubSilentHost } from '../test-utils/start-stub-silent-host';
import { listForkWarnings, pickConsoleSession } from './list-command';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-imps-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const startMemoryForkHost = async () => {
    const box = await startImpdHost(stack, {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      cgroups: buildStubCpuCgroups().cgroups,
    });

    box.fake.agent.version = '0.22.0';

    await box.createTestImage('ubuntu');

    await createReadyImp(box.client, { name: 'dev' });

    return box;
  };

  return { home: { HOME: directory, XDG_CONFIG_HOME: directory }, stack, startMemoryForkHost };
}

test('#listForkWarnings names each thing the fork did not get', () => {
  const warnings = listForkWarnings({ source: 'dev-a', fork: 'dev-b' }, [
    { what: 'secret gh', why: 'not yours to give' },
    { what: 'exposure', why: 'a fork starts private' },
  ]);

  expect(warnings).toStrictEqual([
    'dev-b did not get secret gh of dev-a: not yours to give',
    'dev-b did not get exposure of dev-a: a fork starts private',
  ]);
});

test('#listForkWarnings warns of nothing for a fork that got everything', () => {
  expect(listForkWarnings({ source: 'dev-a', fork: 'dev-b' }, [])).toBeEmpty();
});

test('#fork waits for a fork that outlasts its call, and says to compare the grants', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev', project: 'shop' });

  const held = box.fake.hold('boot');

  const forking = runCLIInProcess({
    args: ['fork', 'shop/dev', 'dev-b'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  await held.reached;

  box.advance(25_000);
  held.release();

  const result = await forking;

  const printed: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout: printed }).toStrictEqual({
    stdout: expect.objectContaining({ name: 'dev-b', project: 'shop', state: 'running' }),
    stderr:
      'impz: shop/dev-b took too long for impd to say what it did not get from shop/dev; compare impz grants list shop/dev-b with impz grants list shop/dev\n',
    code: 0,
  });
});

test('#fork exits 1 when the host has no RAM for the fork', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: {
      IMP_RAM_BUDGET_MIB: '16384',
      IMP_PRIORITY_RAM_MIB: '15872',
      IMP_PRIORITY_IMPS: 'ci-*',
    },
  });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'ci-dev' });

  const result = await runCLIInProcess({
    args: ['fork', 'ci-dev', 'dev-b', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/^impz: RAM_BUDGET_EXCEEDED: not enough RAM: /v),
    code: 1,
  });
});

test('#console refuses a detach key that is not ctrl-<key>', async () => {
  const result = await runCLIInProcess({
    args: ['console', 'box', '--detach-key', 'esc', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: String.raw`impz: --detach-key takes ctrl-<key> (a-z but h, i, j and m; @, \, ], ^ or _) or none, got esc
`,
    code: 2,
  });
});

test('#console refuses an empty session name', async () => {
  const result = await runCLIInProcess({
    args: ['console', 'box', '--session', '', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: 'impz: a session needs a name\n', code: 2 });
});

test.each([
  ['no session on a terminal', {}, true, 'main'],
  ['no session off a terminal', {}, false, null],
  ['a named session off a terminal', { session: 'work' }, false, 'work'],
  ['--no-session on a terminal', { 'no-session': true }, true, null],
] as const)(
  '#pickConsoleSession picks the console session for %s',
  (_case, args, isTerminal, expected) => {
    expect(pickConsoleSession(args, isTerminal)).toBe(expected);
  },
);

test.each([
  [
    ['exec', 'box', '--human', '--require', 'network', '--', 'true'],
    'impz: --require takes broker; not network\n',
  ],
  [
    ['exec', 'box', '--human', '--agent', '--require', 'broker', '--', 'true'],
    'impz: --require does not go with --agent\n',
  ],
])('#exec refuses %p before any call to impd', async (args, stderr) => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args,
    env: { ...ctx.home, IMP_URL: 'http://127.0.0.1:1', IMP_TOKEN: 'imps-token' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr, code: 2 });
});

test('#console refuses --log without a session before any call to impd', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['console', 'dev', '--no-session', '--log', '--human'],
    env: { ...ctx.home, IMP_URL: 'http://127.0.0.1:1', IMP_TOKEN: 'imps-token' },
  });

  expect(result).toStrictEqual({ stdout: '', stderr: 'impz: --log needs a session\n', code: 2 });
});

test('#console makes no call past the feature check for --log on an impd from before session logs', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withoutFeatures: ['sessionLog'],
  });

  const result = await runCLIInProcess({
    args: ['console', 'dev', '--session', 'main', '--log', '--human'],
    env: { ...ctx.home, IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no session logs and would start the session without a log; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('#list lists every saved host and exits 3 when one of them fails', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const laptop = await startImpdHost(ctx.stack, { env: {} });

  const boxImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, boxImage.digest).rootfs, 'rootfs');

  await createImage(box.db, boxImage);
  await createReadyImp(box.client, { name: 'web' });
  await createReadyImp(box.client, { name: 'db' });

  const laptopImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(laptop.dataDir, laptopImage.digest).rootfs, 'rootfs');

  await createImage(laptop.db, laptopImage);
  await createReadyImp(laptop.client, { name: 'dev' });

  await laptop.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  await createReadyImp(laptop.client, { name: 'old' });

  await laptop.client.imps.stop({ name: 'old', waitSeconds: 25 });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: laptop.url, token: laptop.rootToken },
      gone: { url: 'http://127.0.0.1:1', token: 'gone-token' },
    },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all', '--human'], env: ctx.home });

  const rows = listed.stdout.trimEnd().split('\n');

  expect(rows.map((row) => row.split(/\s+/u).slice(0, 3))).toStrictEqual([
    ['HOST', 'NAME', 'STATE'],
    ['box', 'db', 'running'],
    ['box', 'web', 'running'],
    ['laptop', 'dev', 'sleeping'],
    ['laptop', 'old', 'stopped'],
  ]);

  expect(listed.stderr).toMatch(/^impz: gone: [^\n]+\n$/u);
  expect(listed.code).toBe(3);
});

test('#list notes an imp that is on its way to another host', async () => {
  const ctx = await setupTest();
  const held = await createHeldMove(ctx.stack, 'dev');

  const listed = await runCLIInProcess({
    args: ['list', '--human'],
    env: { ...ctx.home, IMP_URL: held.source.url, IMP_TOKEN: TEST_TOKEN },
  });

  const rows = listed.stdout.trimEnd().split('\n');

  expect({ ...listed, stdout: rows[1] }).toStrictEqual({
    stdout: expect.stringMatching(/^dev .* {2}sending$/u),
    stderr: '',
    code: 0,
  });
});

test('#list gives up under --all on a host that never answers once its timer runs out', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'web' });

  // takes the connection and never answers, as a sleeping laptop's impd
  // does from behind a stalled tailnet path
  const silent = startStubSilentHost(ctx.stack);

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      silent: { url: silent.url, token: 'silent-token' },
    },
  });

  const timeouts = createFakeClock();

  const listing = runCLIInProcess({
    args: ['list', '--all', '--human'],
    env: ctx.home,
    clock: timeouts,
  });

  await waitFor(() => {
    expect({ delays: timeouts.delays, pending: timeouts.countPending() }).toStrictEqual({
      delays: [5000, 5000],
      pending: 1,
    });
  });

  fireNextTimer(timeouts);

  const listed = await listing;

  const rows = listed.stdout.trimEnd().split('\n');

  expect(rows.map((row) => row.split(/\s+/u).slice(0, 3))).toStrictEqual([
    ['HOST', 'NAME', 'STATE'],
    ['box', 'web', 'running'],
  ]);

  expect(silent.requests).toStrictEqual(['/rpc/imps/list']);
  expect(listed.stderr).toBe('impz: silent: no answer in 5 s\n');
  expect(listed.code).toBe(3);
});

test('#list never prints a saved token under --all', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'web' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      gone: { url: 'http://127.0.0.1:1', token: 'gone-token' },
    },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all', '--human'], env: ctx.home });

  const printed = `${listed.stdout}${listed.stderr}`;

  expect(printed).not.toInclude(box.rootToken);
  expect(printed).not.toInclude('gone-token');
});

test('#list prints the imps and the errors of every host as JSON for --all, and exits 3 when one host fails', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const laptop = await startImpdHost(ctx.stack, { env: {} });

  const boxImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, boxImage.digest).rootfs, 'rootfs');

  await createImage(box.db, boxImage);
  await createReadyImp(box.client, { name: 'web' });
  await createReadyImp(box.client, { name: 'db' });

  const laptopImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(laptop.dataDir, laptopImage.digest).rootfs, 'rootfs');

  await createImage(laptop.db, laptopImage);
  await createReadyImp(laptop.client, { name: 'dev' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: laptop.url, token: laptop.rootToken },
      gone: { url: 'http://127.0.0.1:1', token: 'gone-token' },
    },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all'], env: ctx.home });

  const body: unknown = JSON.parse(listed.stdout);

  const boxImps = await box.client.imps.list();
  const laptopImps = await laptop.client.imps.list();

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(
    JSON.stringify([
      ...boxImps.map((imp) => Object.assign(imp, { host: 'box' })),
      ...laptopImps.map((imp) => Object.assign(imp, { host: 'laptop' })),
    ]),
  );

  expect(body).toStrictEqual({
    imps: sent,
    errors: [{ host: 'gone', message: expect.any(String) }],
  });

  expect(JSON.parse(listed.stderr)).toStrictEqual({
    error: { kind: 'unavailable', message: expect.stringMatching(/^gone: /u) },
  });

  expect(listed.code).toBe(3);
});

test('#list prints an empty JSON list and exits 3 when no host answers --all', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.home, {
    current: 'gone',
    hosts: {
      gone: { url: 'http://127.0.0.1:1', token: 'imps-token' },
      away: { url: 'http://127.0.0.1:2', token: 'imps-token' },
    },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all'], env: ctx.home });

  const body: unknown = JSON.parse(listed.stdout);

  expect(body).toStrictEqual({
    imps: [],
    errors: [
      { host: 'away', message: expect.any(String) },
      { host: 'gone', message: expect.any(String) },
    ],
  });

  expect(JSON.parse(listed.stderr)).toStrictEqual({
    error: {
      kind: 'unavailable',
      message: expect.stringMatching(/^away: [^;]+; gone: [^;]+$/u),
    },
  });

  expect(listed.code).toBe(3);
});

test('#list lists no builder under --all', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const laptop = await startImpdHost(ctx.stack, { env: {} });
  const boxImage = await createImage(box.db, buildMockNewImage({ name: 'base' }));

  await createImp(
    box.db,
    buildMockNewImp({
      name: 'box-builder',
      imageName: boxImage.name,
      imageArtifactId: boxImage.id,
      kind: 'builder',
    }),
  );

  const laptopImage = await createImage(laptop.db, buildMockNewImage({ name: 'base' }));

  await createImp(
    laptop.db,
    buildMockNewImp({
      name: 'laptop-builder',
      imageName: laptopImage.name,
      imageArtifactId: laptopImage.id,
      kind: 'builder',
    }),
  );

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: laptop.url, token: laptop.rootToken },
    },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all'], env: ctx.home });

  const body: unknown = JSON.parse(listed.stdout);

  expect(body).toStrictEqual({ imps: [], errors: [] });
});

test('#list refuses --all with --host', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: 'http://127.0.0.1:1', token: 'imps-token' } },
  });

  const listed = await runCLIInProcess({
    args: ['--host', 'box', 'list', '--all', '--human'],
    env: ctx.home,
  });

  expect(listed).toStrictEqual({
    stdout: '',
    stderr: 'impz: --all lists every saved host; drop --host\n',
    code: 2,
  });
});

test('#list lists the current host alone without --all', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'db' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: 'http://127.0.0.1:1', token: 'laptop-token' },
    },
  });

  const listed = await runCLIInProcess({ args: ['list'], env: ctx.home });
  const imps = await box.client.imps.list();

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify(imps));
  const stdout: unknown = JSON.parse(listed.stdout);

  expect({ ...listed, stdout }).toStrictEqual({
    stdout: sent,
    stderr: '',
    code: 0,
  });
});

test('#list prints its JSON in the shape of the committed schema', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'db' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const listed = await runCLIInProcess({ args: ['list'], env: ctx.home });

  expect(listed.code).toBe(0);
  expect(readJsonOutput('list', listed.stdout).data).toStrictEqual(JSON.parse(listed.stdout));
});

test('#list marks an awake imp whose inner container is down', async () => {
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

  const listed = await runCLIInProcess({ args: ['list', '--human'], env: ctx.home });

  const row = listed.stdout.split('\n').find((line) => line.startsWith('web '));

  expect(listed.code).toBe(0);
  expect(row).toInclude('container down');
});

test('#list passes through as sent a host field that a newer impd adds to its imps', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'db' });

  const newer = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withFields: { 'imps/list': { host: 'peer' } },
  });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: newer.url, token: box.rootToken } },
  });

  const listed = await runCLIInProcess({ args: ['list'], env: ctx.home });
  const imps = await box.client.imps.list();

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(
    JSON.stringify(imps.map((imp) => Object.assign(imp, { host: 'peer' }))),
  );

  const stdout: unknown = JSON.parse(listed.stdout);

  expect({ ...listed, stdout }).toStrictEqual({
    stdout: sent,
    stderr: '',
    code: 0,
  });
});

test('#list names the saved host under --all over a host field that a newer impd adds', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'db' });

  const newer = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withFields: { 'imps/list': { host: 'peer' } },
  });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: newer.url, token: box.rootToken } },
  });

  const listed = await runCLIInProcess({ args: ['list', '--all'], env: ctx.home });
  const imps = await box.client.imps.list();

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(
    JSON.stringify(imps.map((imp) => Object.assign(imp, { host: 'box' }))),
  );

  const stdout: unknown = JSON.parse(listed.stdout);

  expect({ ...listed, stdout }).toStrictEqual({
    stdout: { imps: sent, errors: [] },
    stderr: '',
    code: 0,
  });
});

test('#url prints the URL on the internet before the local one, and the URL of each service last', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: {
      // the certificate order and the DNS calls go to a closed port
      IMP_E2E: '1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  await box.createTestImage('ubuntu');

  const imp = await createReadyImp(box.client, { name: 'box' });

  await seedServicePort(box.db, imp.id, { service: 'api', port: 3000 });

  await box.client.imps.expose({ name: 'box', auth: 'token' });

  const printed = await runCLIInProcess({
    args: ['url', 'box', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(printed).toStrictEqual({
    stdout: [
      'https://box.imp.example.com\n',
      'http://box.imp.localhost:7080\n',
      'http://api--box.imp.localhost:7080\n',
    ].join(''),
    stderr: '',
    code: 0,
  });
});

test('#sleep sleeps an imp even when a stop hook refuses an ordinary sleep', async () => {
  const ctx = await setupTest();

  const asked: string[] = [];

  const box = await startImpdHost(ctx.stack, {
    env: {},
    boundaries: {
      stopParts: [
        {
          name: 'approval',
          hooks: {
            beforeStop: (_imp, notice) => {
              asked.push(notice.how);

              return Promise.resolve(new Error('Work is active.'));
            },
          },
        },
      ],
    },
  });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const slept = await runCLIInProcess({ args: ['sleep', 'dev'], env: ctx.home });
  const [imp] = await box.client.imps.list();

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify(imp));
  const printed: unknown = JSON.parse(slept.stdout);

  expect({ ...slept, stdout: printed }).toStrictEqual({
    stdout: sent,
    stderr: '',
    code: 0,
  });

  expect(imp?.state).toBe('sleeping');
  expect(asked).toStrictEqual(['forced']);
});

test('#sleep exits 1 with DISK_FULL on stderr when the disk has no room for the memory', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev', memoryMib: 1024 });

  box.diskUsage.usedBytes = 94.5 * 1024 ** 3;
  box.diskUsage.availableBytes = 5.5 * 1024 ** 3;

  const slept = await runCLIInProcess({
    args: ['sleep', 'dev', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const imp = await box.client.imps.get({ name: 'dev' });

  const received: unknown = slept;

  expect(received).toStrictEqual({
    stdout: '',
    stderr: expect.toStartWith('impz: DISK_FULL: '),
    code: 1,
  });

  expect(imp.state).toBe('running');
});

test('#fork refuses --label on an impd from before projects, and makes no fork', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'dev' });

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withoutFeatures: ['projects'],
  });

  const result = await runCLIInProcess({
    args: ['fork', 'dev', 'dev-b', '--label', 'tier=web', '--human'],
    env: { ...ctx.home, IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  const fork = await readImpByName(box.db, 'dev-b');

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no projects or labels on an imp and would make the fork without them; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(fork).toBeUndefined();
});

test('#fork --memory makes a memory fork of the running imp', async () => {
  const ctx = await setupTest();
  const box = await ctx.startMemoryForkHost();

  const result = await runCLIInProcess({
    args: ['fork', 'dev', 'dev-b', '--memory'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const fork = await readImpByName(box.db, 'dev-b');

  invariant(fork);

  const meta = await readSleepMeta(box.db, fork.id);

  const printed: unknown = JSON.parse(result.stdout);

  expect({
    code: result.code,
    stderr: result.stderr,
    printed,
    isMemoryFork: meta?.fork !== undefined,
  }).toStrictEqual({
    code: 0,
    stderr: '',
    printed: expect.objectContaining({ id: fork.id, name: 'dev-b' }),
    isMemoryFork: true,
  });
});

test('#fork makes a disk fork when --memory is left off', async () => {
  const ctx = await setupTest();
  const box = await ctx.startMemoryForkHost();

  await runCLIInProcess({
    args: ['fork', 'dev', 'dev-b', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const fork = await readImpByName(box.db, 'dev-b');

  invariant(fork);

  const meta = await readSleepMeta(box.db, fork.id);

  expect(meta?.fork).toBeUndefined();
});

test('#fork refuses --memory with --from, and sends no request', async () => {
  const ctx = await setupTest();

  const stub = startStubImpdRelease(ctx.stack, () => Promise.resolve(new Response('{}')));

  const result = await runCLIInProcess({
    args: ['fork', 'dev', 'dev-b', '--memory', '--from', 'one', '--human'],
    env: { ...ctx.home, IMP_URL: stub.url, IMP_TOKEN: 'token' },
  });

  expect({ ...result, calls: stub.calls }).toStrictEqual({
    stdout: '',
    stderr:
      'impz: --memory copies a running imp and takes no checkpoint; drop --memory or --from\n',
    code: 2,
    calls: [],
  });
});

test('#fork refuses --memory on an impd from before memory forks, and makes no fork', async () => {
  const ctx = await setupTest();
  const box = await ctx.startMemoryForkHost();

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withoutFeatures: ['memoryForks'],
  });

  const result = await runCLIInProcess({
    args: ['fork', 'dev', 'dev-b', '--memory', '--human'],
    env: { ...ctx.home, IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  expect({ ...result, fork: await readImpByName(box.db, 'dev-b') }).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd does not advertise memory forks and would not be asked to make a memory fork; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
    fork: undefined,
  });
});

test('#console exits with the exit code of its shell', async () => {
  const ctx = await setupTest();

  const asked: (readonly string[])[] = [];

  // the login shell that the console picks would read this machine's own profile
  const box = await startTestImpd(ctx.stack, {
    guest: {
      exec: (run) => {
        asked.push(run.argv);

        return runLocalCommand({ ...run, argv: ['/bin/sh'] });
      },
    },
  });

  await box.createTestImage('ubuntu');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['console', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: TEST_TOKEN },
    stdin: 'echo console-$((40 + 2))\nexit 5\n',
  });

  expect(result).toStrictEqual({
    stdout: expect.toInclude('console-42'),
    stderr: '',
    code: 5,
  });

  expect(asked).toStrictEqual([['/bin/sh', '-c', CONSOLE_SHELL]]);
});

test.each([['start'], ['wake']])(
  'it boots a stopped imp for %s and prints it as impd returns it',
  async (verb) => {
    const ctx = await setupTest();
    const box = await startImpdHost(ctx.stack, { env: {} });

    await box.createTestImage('base');

    await createReadyImp(box.client, { name: 'dev' });

    await box.client.imps.stop({ name: 'dev', waitSeconds: 25 });

    const result = await runCLIInProcess({
      args: [verb, 'dev'],
      env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
    });

    const stdout: unknown = JSON.parse(result.stdout);

    expect({ ...result, stdout }).toStrictEqual({
      stdout: expect.objectContaining({ name: 'dev', state: 'running' }),
      stderr: '',
      code: 0,
    });
  },
);

test('#sleep waits for a sleep that outlasts its call, and prints the sleeping imp', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const held = box.fake.hold('sleep');

  const running = runCLIInProcess({
    args: ['sleep', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  await held.reached;

  box.advance(25_000);
  held.release();

  const result = await running;

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: expect.objectContaining({ name: 'dev', state: 'sleeping' }),
    stderr: '',
    code: 0,
  });
});

test('#start fails with the code and message of a boot that failed', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  await box.client.imps.stop({ name: 'dev', waitSeconds: 25 });

  box.fake.queue('boot', 'fail');

  const result = await runCLIInProcess({
    args: ['start', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.toInclude('Internal server error'),
    code: 4,
  });
});

test('#stop prints the stopped imp as impd returns it', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['stop', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: expect.objectContaining({ name: 'dev', state: 'stopped' }),
    stderr: '',
    code: 0,
  });
});

test.each([
  { verb: 'start', args: ['start', 'dev'], name: 'dev', state: 'running' },
  { verb: 'stop', args: ['stop', 'dev'], name: 'dev', state: 'stopped' },
  { verb: 'sleep', args: ['sleep', 'dev'], name: 'dev', state: 'sleeping' },
  { verb: 'wake', args: ['wake', 'dev'], name: 'dev', state: 'running' },
  { verb: 'fork', args: ['fork', 'dev', 'dev-b'], name: 'dev-b', state: 'running' },
])('it prints the imp of $verb as a table for --human', async (row) => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: [...row.args, '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const rows = result.stdout.trimEnd().split('\n');

  expect({
    rows: rows.map((line) => line.split(/\s+/u).slice(0, 3)),
    stderr: result.stderr,
    code: result.code,
  }).toStrictEqual({
    rows: [
      ['NAME', 'STATE', 'IMAGE'],
      [row.name, row.state, 'base'],
    ],
    stderr: '',
    code: 0,
  });
});

test.each([
  { form: 'an empty JSON object', flags: [], stdout: '{}\n' },
  { form: 'nothing', flags: ['--human'], stdout: '' },
])('#remove destroys the imp and prints $form for the flags $flags', async (row) => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['remove', 'dev', ...row.flags],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const imps = await box.client.imps.list();

  expect({ ...result, imps }).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0, imps: [] });
});

test('#remove waits for a removal that outlasts its call', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const held = box.fake.hold('stop');

  const running = runCLIInProcess({
    args: ['remove', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  await held.reached;

  box.advance(25_000);
  held.release();

  const result = await running;
  const imps = await box.client.imps.list();

  expect({ ...result, imps }).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0, imps: [] });
});

test('#remove fails with the code and message of a removal that is parked', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  box.fake.queue('stop', 'fail', 'fail', 'fail');

  const result = await runCLIInProcess({
    args: ['remove', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"PARKED","message":"The removal needs recovery before it can finish."}}\n',
    code: 1,
  });
});

test('#remove prints impd’s refusal as one line of JSON and exits 1 for an imp that does not exist', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const result = await runCLIInProcess({
    args: ['remove', 'ghost'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"refused","code":"NOT_FOUND","message":"imp ghost not found","data":{"kind":"imp","name":"ghost"}}}\n',
    code: 1,
  });
});

test('#url prints every URL impd gives the imp as JSON', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['url', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const urls = await box.client.imps.url({ name: 'dev' });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({ stdout: urls, stderr: '', code: 0 });
});

test('#url prints one URL a line for --human', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  const imp = await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['url', 'dev', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({ stdout: `${imp.url}\n`, stderr: '', code: 0 });
});

test('#url names the part of impd whose URLs it could not read', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: { IMP_TAILSCALE_NODE: '1' },
    boundaries: { readTailscale: () => Promise.reject(new Error('tailscaled is down')) },
  });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['url', 'dev'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '{"addresses":[],"missing":["wake-proxy"]}\n',
    stderr: 'impz: impd could not read the URLs of wake-proxy; run impz url again\n',
    code: 0,
  });
});

test('#setPolicy warns when a connection that the policy forbids may still be open', async () => {
  const ctx = await setupTest();

  const box = await startImpdHost(ctx.stack, {
    env: {},
    boundaries: {
      egress: { flushConnections: () => Promise.reject(new Error('conntrack is not installed')) },
    },
  });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['set-policy', 'dev', 'none'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '{"policy":{"mode":"none","allow":[]},"stillOpen":"conntrack is not installed"}\n',
    stderr: 'warning: conntrack is not installed\n',
    code: 0,
  });
});

test.each([
  {
    form: 'JSON',
    flags: [],
    stdout: '{"policy":{"mode":"box","allow":["example.com"]},"stillOpen":null}\n',
  },
  { form: 'text', flags: ['--human'], stdout: 'box: example.com\n' },
])('#setPolicy sets the policy and prints it as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['set-policy', 'dev', 'box', '--allow', 'example.com', ...row.flags],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const policy = await box.client.imps.policy({ name: 'dev' });

  expect({ ...result, policy }).toStrictEqual({
    stdout: row.stdout,
    stderr: '',
    code: 0,
    policy: { mode: 'box', allow: ['example.com'] },
  });
});

test.each([
  { form: 'JSON', flags: [], stdout: '{"mode":"open","allow":[]}\n' },
  { form: 'text', flags: ['--human'], stdout: 'open\n' },
])('#policy prints the policy as $form for the flags $flags', async (row) => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['policy', 'dev', ...row.flags],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({ stdout: row.stdout, stderr: '', code: 0 });
});
