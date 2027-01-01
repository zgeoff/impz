import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildImagePaths,
  buildMockNewImage,
  createImage,
  createStubCloudflareApi,
  readImpByName,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { seedAwakeUntil } from '@impz/daemon/test-utils/platform/seed-awake-until';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-imps-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { home: { HOME: directory, XDG_CONFIG_HOME: directory }, stack };
}

test('#create refuses a size that is not a whole positive number', async () => {
  const result = await runCLIInProcess({
    args: ['create', 'box', '--memory', '1.5g', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: not a size: 1.5g (try 512m, 2g, 1t, or MiB as a whole number)\n',
    code: 2,
  });
});

test('#create refuses an IMP_URL that is not an http URL', async () => {
  const result = await runCLIInProcess({
    args: ['create', 'box', '--human'],
    env: { IMP_URL: 'localhost:7070' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: IMP_URL is not an http(s) URL: localhost:7070\n',
    code: 2,
  });
});

test('#create refuses --auth without --public before any call to impd', async () => {
  const result = await runCLIInProcess({
    args: ['create', 'box', '--auth', 'basic', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --auth and --user need --public\n',
    code: 2,
  });
});

test('#create refuses --public for a token limited to some imps, and creates nothing', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const limited = await box.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev*'],
  });

  const result = await runCLIInProcess({
    args: ['create', 'dev', '--public', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: limited.secret },
  });

  const imps = await box.client.imps.list();

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --public needs a token with manage scope on the host; this one is limited\n',
    code: 1,
  });

  // no imp of any name exists, so the command sent no create
  expect(imps).toStrictEqual([]);
});

test('#create refuses --public for a token with read on every imp and manage on a project, and creates nothing', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const scoped = await box.client.tokens.create({
    name: 'agent',
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'manage', on: { projects: ['shop'] } },
    ],
  });

  const result = await runCLIInProcess({
    args: ['create', 'dev', '--public', '--human'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: scoped.secret },
  });

  const imps = await box.client.imps.list();

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --public needs a token with manage scope on the host; this one is limited\n',
    code: 1,
  });

  // no imp of any name exists, so the command sent no create
  expect(imps).toStrictEqual([]);
});

test('#create creates and exposes the imp for --public with a token that has manage on every imp', async () => {
  const ctx = await setupTest();

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  // a domain and a public address, so impd can expose the imp; a closed ACME
  // port, so impd's certificate order never leaves the host
  const box = await startImpdHost(ctx.stack, {
    env: {
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const manager = await box.client.tokens.create({
    name: 'agent',
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const result = await runCLIInProcess({
    args: ['create', 'dev', '--public'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: manager.secret },
  });

  const dev = await readImpByName(box.db, 'dev');

  expect(result.code).toBe(0);
  expect(result.stderr).toBe('');

  expect(JSON.parse(result.stdout)).toMatchObject({
    public: { url: 'https://dev.imp.example.com' },
  });

  expect(dev?.name).toBe('dev');
});

test('#create creates an imp left out of every backup for --no-backup', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const result = await runCLIInProcess({
    args: ['create', 'chat', '--image', 'base', '--no-backup'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const chat = await readImpByName(box.db, 'chat');

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ name: 'chat', backup: false });
  expect(chat?.isBackedUp).toBe(false);
});

test('#create refuses --no-backup on an impd from before the setting, and creates nothing', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withoutFeatures: ['backupOptOut'],
  });

  const result = await runCLIInProcess({
    args: ['create', 'chat', '--image', 'base', '--no-backup', '--human'],
    env: { ...ctx.home, IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  const chat = await readImpByName(box.db, 'chat');

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no backup opt-out and would back the imp up anyway; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(chat).toBeUndefined();
});

test('#create refuses --place with --host', async () => {
  const ctx = await setupTest();

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: 'http://127.0.0.1:1', token: 'imps-token' } },
  });

  const placed = await runCLIInProcess({
    args: ['--host', 'box', 'create', 'dev', '--place', '--human'],
    env: ctx.home,
  });

  expect(placed).toStrictEqual({
    stdout: '',
    stderr: 'impz: --place picks among the saved hosts; drop --host\n',
    code: 2,
  });
});

test('#create skips a host without the image and one that is full under --place', async () => {
  const ctx = await setupTest();
  const big = await startImpdHost(ctx.stack, { env: { IMP_KSM: '1' } });
  const small = await startImpdHost(ctx.stack, { env: {} });
  const bare = await startImpdHost(ctx.stack, { env: {} });

  // the governor keeps a held imp's KSM saving free, which leaves no room for a boot on big
  const bigImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(big.dataDir, bigImage.digest).rootfs, 'rootfs');

  await createImage(big.db, bigImage);

  const held = await createReadyImp(big.client, { name: 'held' });

  await seedAwakeUntil(big.tableCore, held.id, big.now() + 3_600_000);

  big.ksm.profitMib = 16_000;

  const smallImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(small.dataDir, smallImage.digest).rootfs, 'rootfs');

  await createImage(small.db, smallImage);
  await createReadyImp(small.client, { name: 'web' });
  await createReadyImp(small.client, { name: 'db' });

  const bareImage = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(bare.dataDir, bareImage.digest).rootfs, 'rootfs');

  await createImage(bare.db, bareImage);

  writeHostConfig(ctx.home, {
    current: 'big',
    hosts: {
      big: { url: big.url, token: big.rootToken },
      small: { url: small.url, token: small.rootToken },
      bare: { url: bare.url, token: bare.rootToken },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--place'],
    env: ctx.home,
  });

  const body: unknown = JSON.parse(placed.stdout);

  const created = await small.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify({ host: 'small', imp: created }));

  expect(placed.stderr).toBe(
    [
      'impz: bare: skipped: image base not found',
      'impz: big: skipped: not enough RAM: 17024 of 16384 MiB in use, 1024 MiB requested, and no idle imp left to sleep',
      'impz: placing on small',
      '',
    ].join('\n'),
  );

  expect(body).toStrictEqual(sent);
  expect(placed.code).toBe(0);

  const bigDev = await readImpByName(big.db, 'dev');

  expect(bigDev).toBeUndefined();

  const bareDev = await readImpByName(bare.db, 'dev');

  expect(bareDev).toBeUndefined();
});

test('#create places on the other host under --place when one has free RAM only in its kept priority RAM', async () => {
  const ctx = await setupTest();

  const kept = await startImpdHost(ctx.stack, {
    env: {
      IMP_RAM_BUDGET_MIB: '16384',
      IMP_PRIORITY_RAM_MIB: '15872',
      IMP_PRIORITY_IMPS: 'ci-*',
    },
  });

  const open = await startImpdHost(ctx.stack, { env: { IMP_RAM_BUDGET_MIB: '8192' } });

  const keptImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(kept.dataDir, keptImage.digest).rootfs, 'rootfs');

  await createImage(kept.db, keptImage);

  const openImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(open.dataDir, openImage.digest).rootfs, 'rootfs');

  await createImage(open.db, openImage);

  writeHostConfig(ctx.home, {
    current: 'kept',
    hosts: {
      kept: { url: kept.url, token: kept.rootToken },
      open: { url: open.url, token: open.rootToken },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--place'],
    env: ctx.home,
  });

  const body: unknown = JSON.parse(placed.stdout);

  const created = await open.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify({ host: 'open', imp: created }));

  expect({ ...placed, stdout: body }).toStrictEqual({
    stdout: sent,
    stderr:
      'impz: kept: skipped: not enough RAM: 0 of 16384 MiB in use and 15872 MiB kept for priority imps (ci-*), 1024 MiB requested, and no idle imp left to sleep\nimpz: placing on open\n',
    code: 0,
  });
});

test('#create places on a reachable host under --place when another saved host does not answer', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      gone: { url: 'http://127.0.0.1:1', token: 'gone-token' },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--place'],
    env: ctx.home,
  });

  const created = await box.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(JSON.stringify({ host: 'box', imp: created }));

  // an older Bun leaves the error's code out of a fetch error's message
  const stdout: unknown = JSON.parse(placed.stdout);

  expect({ ...placed, stdout }).toStrictEqual({
    stdout: sent,
    stderr: expect.stringMatching(
      /^impz: gone: skipped: (?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?\nimpz: placing on box\n$/v,
    ),
    code: 0,
  });
});

test('#create refuses --place when no saved host can take the imp', async () => {
  const ctx = await setupTest();
  const bare = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(bare.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(bare.db, image);

  writeHostConfig(ctx.home, {
    current: 'bare',
    hosts: { bare: { url: bare.url, token: bare.rootToken } },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--place', '--human'],
    env: ctx.home,
  });

  const dev = await readImpByName(bare.db, 'dev');

  expect(placed).toStrictEqual({
    stdout: '',
    stderr: 'impz: bare: skipped: image base not found\nimpz: no saved host can take the imp\n',
    code: 1,
  });

  expect(dev).toBeUndefined();
});

test('#create refuses --place for a name a saved host has already', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const laptop = await startImpdHost(ctx.stack, { env: {} });

  const boxImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, boxImage.digest).rootfs, 'rootfs');

  await createImage(box.db, boxImage);
  await createReadyImp(box.client, { name: 'web' });

  const laptopImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(laptop.dataDir, laptopImage.digest).rootfs, 'rootfs');

  await createImage(laptop.db, laptopImage);
  await createReadyImp(laptop.client, { name: 'dev' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: laptop.url, token: laptop.rootToken },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--place', '--human'],
    env: ctx.home,
  });

  expect(placed).toStrictEqual({
    stdout: '',
    stderr: 'impz: dev exists on laptop already; pick another name\n',
    code: 1,
  });

  const boxDev = await readImpByName(box.db, 'dev');

  expect(boxDev).toBeUndefined();
});

test('#create refuses --place for a name on a saved host whose token may not make imps', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });
  const laptop = await startImpdHost(ctx.stack, { env: {} });

  const boxImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, boxImage.digest).rootfs, 'rootfs');

  await createImage(box.db, boxImage);

  const laptopImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(laptop.dataDir, laptopImage.digest).rootfs, 'rootfs');

  await createImage(laptop.db, laptopImage);
  await createReadyImp(laptop.client, { name: 'dev' });

  const watcher = await laptop.client.tokens.create({ name: 'watcher', scope: 'read' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: {
      box: { url: box.url, token: box.rootToken },
      laptop: { url: laptop.url, token: watcher.secret },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--place', '--human'],
    env: ctx.home,
  });

  expect(placed).toStrictEqual({
    stdout: '',
    stderr: 'impz: dev exists on laptop already; pick another name\n',
    code: 1,
  });

  const boxDev = await readImpByName(box.db, 'dev');

  expect(boxDev).toBeUndefined();
});

test('#create passes over a host whose token is limited, then exposes, under --place --public', async () => {
  const ctx = await setupTest();
  const big = await startImpdHost(ctx.stack, { env: {} });

  const cloudflare = createStubCloudflareApi({ tokens: ['unused'] });

  await cloudflare.zones.create({ name: 'imp.example.com' });

  network.use(...cloudflare.handlers);

  // a domain and a public address, so impd can expose the imp; a closed ACME
  // port, so impd's certificate order never leaves the host
  const small = await startImpdHost(ctx.stack, {
    env: {
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  const bigImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(big.dataDir, bigImage.digest).rootfs, 'rootfs');

  await createImage(big.db, bigImage);

  const limited = await big.client.tokens.create({
    name: 'agent',
    scope: 'manage',
    imps: ['dev*'],
  });

  const smallImage = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(small.dataDir, smallImage.digest).rootfs, 'rootfs');

  await createImage(small.db, smallImage);

  writeHostConfig(ctx.home, {
    current: 'big',
    hosts: {
      big: { url: big.url, token: limited.secret },
      small: { url: small.url, token: small.rootToken },
    },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--place', '--public'],
    env: ctx.home,
  });

  const body: unknown = JSON.parse(placed.stdout);

  const { public: _exposed, ...created } = await small.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const imp: unknown = JSON.parse(JSON.stringify(created));

  expect(placed.stderr).toBe(
    [
      'impz: big: skipped: its token is limited to some imps, which --public needs it not to be',
      'impz: placing on small',
      '',
    ].join('\n'),
  );

  expect(body).toStrictEqual({
    host: 'small',
    imp,
    public: {
      url: 'https://dev.imp.example.com',
      auth: 'token',
      user: null,
      credential: expect.any(String),
    },
  });

  expect(placed.code).toBe(0);

  const bigDev = await readImpByName(big.db, 'dev');

  expect(bigDev).toBeUndefined();
});

test('#create names the host of a failure after a placed create, and still writes the imp', async () => {
  const ctx = await setupTest();

  // box has no IMP_PUBLIC_IP, so its expose fails
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const placed = await runCLIInProcess({
    args: ['create', 'dev', '--place', '--public'],
    env: ctx.home,
  });

  const body: unknown = JSON.parse(placed.stdout);

  const created = await box.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(
    JSON.stringify({
      host: 'box',
      imp: created,
      error: 'PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
    }),
  );

  expect(placed.stderr).toBe(
    'impz: placing on box\n{"error":{"kind":"refused","code":"CREATED_NOT_SET_UP","message":"dev was created on box; PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host"}}\n',
  );

  expect(body).toStrictEqual(sent);
  expect(placed.code).toBe(1);
});

test('#create prints the current saved host, the imp and the error, and exits 1, when the expose fails', async () => {
  const ctx = await setupTest();

  // box has no IMP_PUBLIC_IP, so its expose fails
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const result = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--public'],
    env: ctx.home,
  });

  const stdout: unknown = JSON.parse(result.stdout);

  const created = await box.client.imps.get({ name: 'dev' });

  // oxlint-disable-next-line unicorn/prefer-structured-clone -- the wire turns dates into strings, as JSON does
  const sent: unknown = JSON.parse(
    JSON.stringify({
      host: 'box',
      imp: created,
      error: 'PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
    }),
  );

  expect({ ...result, stdout }).toStrictEqual({
    stdout: sent,
    stderr:
      '{"error":{"kind":"refused","code":"CREATED_NOT_SET_UP","message":"dev was created on box; PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host"}}\n',
    code: 1,
  });
});

test('#create names no host when the expose fails on an impd reached through IMP_URL', async () => {
  const ctx = await setupTest();

  // box has no IMP_PUBLIC_IP, so its expose fails
  const box = await startImpdHost(ctx.stack, { env: {} });

  await box.createTestImage('base');

  const result = await runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--public'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: {
      host: null,
      imp: expect.objectContaining({ name: 'dev', state: 'running' }),
      error: 'PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
    },
    stderr:
      '{"error":{"kind":"refused","code":"CREATED_NOT_SET_UP","message":"dev was created; PRECONDITION_FAILED: public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host"}}\n',
    code: 1,
  });
});

test('#create creates an imp in a project with its labels for --project and --label', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const result = await runCLIInProcess({
    args: ['create', 'pr-142', '--image', 'base', '--project', 'shop', '--label', 'tier=web'],
    env: { ...ctx.home, IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const read = await box.client.imps.get({ name: 'shop/pr-142' });

  expect(result.code).toBe(0);

  expect(JSON.parse(result.stdout)).toMatchObject({
    id: read.id,
    project: 'shop',
    labels: { tier: 'web' },
  });
});

test('#create refuses a label with no value before any call to impd', async () => {
  const result = await runCLIInProcess({
    args: ['create', 'box', '--label', 'tier', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --label tier: want KEY=VALUE\n',
    code: 2,
  });
});

test('#create refuses --project on an impd from before projects, and creates nothing', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  const older = startStubImpdRelease(ctx.stack, box.sendRequest, {
    withoutFeatures: ['projects'],
  });

  const result = await runCLIInProcess({
    args: [
      'create',
      'web',
      '--image',
      'base',
      '--project',
      'shop',
      '--label',
      'tier=web',
      '--human',
    ],
    env: { ...ctx.home, IMP_URL: older.url, IMP_TOKEN: box.rootToken },
  });

  const created = await readImpByName(box.db, 'web');

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no projects or labels on an imp and would make a plain imp without them; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(created).toBeUndefined();
});

test('#create places a project imp under --place on a host that holds the bare name', async () => {
  const ctx = await setupTest();
  const box = await startImpdHost(ctx.stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name: 'web', image: 'base' });

  writeHostConfig(ctx.home, {
    current: 'box',
    hosts: { box: { url: box.url, token: box.rootToken } },
  });

  const placed = await runCLIInProcess({
    args: [
      'create',
      'web',
      '--image',
      'base',
      '--project',
      'shop',
      '--label',
      'tier=web',
      '--place',
      '--human',
    ],
    env: ctx.home,
  });

  const created = await box.client.imps.get({ name: 'shop/web' });

  const row = placed.stdout.split('\n')[1]?.split(/\s+/u).slice(0, 3);

  expect({ ...placed, stdout: row }).toStrictEqual({
    stdout: ['shop/web', 'running', 'base'],
    stderr: 'impz: placing on box\n',
    code: 0,
  });

  expect(created).toMatchObject({ project: 'shop', labels: { tier: 'web' } });
});
