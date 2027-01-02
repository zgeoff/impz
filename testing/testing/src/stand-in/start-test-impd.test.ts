import { expect, onTestFinished, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createImpClient } from '@impz/client';
import { listStoredImps } from '@impz/daemon/host/core/stored-imps';
import { buildImpPaths } from '@impz/daemon/host/vm/storage/build-imp-paths';
import { createXfsBackend } from '@impz/daemon/host/vm/storage/create-xfs-backend';
import { getStubPid } from '@impz/daemon/test-utils/core/get-stub-pid';
import { buildStubFetch } from '@impz/daemon/test-utils/platform/build-stub-fetch';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { buildOperationKiller } from '../test-utils/build-operation-killer';
import { formatRunPrefix } from './platform/format-run-prefix';
import { readRunOwner } from './platform/read-run-owner';
import { startTestImpd } from './start-test-impd';
import { StubVmError } from './vm/build-stub-vmm';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return Object.assign(harness, { stack });
}

test('it runs every startup step that main.ts runs, in order', async () => {
  const ctx = await setupTest();

  expect(ctx.impd.startup).toStrictEqual([
    'build',
    'check-list',
    'disks',
    'beforeImps',
    'networks',
    'cut-work',
    'match',
    'long-work',
    'claims',
    'afterImps',
    'open',
  ]);
});

test('it boots imps on the stub VMM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [imp] = await listStoredImps(ctx.db);

  invariant(imp);

  expect(imp.state).toBe('running');
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, { vmId: imp.vmID }))).toBeTrue();
});

test('it serves the API to its root client', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const imps = await ctx.client.imps.list({});

  expect(imps.map((imp) => imp.name)).toStrictEqual(['dev']);
});

test('it serves the API on a loopback port', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'loopback-token' });

  const client = createImpClient({ url: harness.url, token: 'loopback-token' });

  const info = await client.system.info();

  expect(info.storage.backend).toBe('xfs');
});

test('it refuses a client whose token impd never issued', async () => {
  const ctx = await setupTest();

  await expect(ctx.buildClient('unknown-token').imps.list({})).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('it records an unexpected RPC failure in the harness', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  expect(ctx.rpcFailures).toStrictEqual([expect.any(StubVmError)]);
});

test('it logs an unexpected RPC failure to the harness log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  expect(ctx.logs).toSatisfyAny(
    (line: string) =>
      line.startsWith('ERROR impd.api rpc failed: ') &&
      line.includes('StubVmError: boot failed: no agent'),
  );
});

test('it records no failure the API returns as an expected error', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.imps.get({ name: 'missing' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  expect(ctx.rpcFailures).toBeEmpty();
});

test('it runs a ticker only when the test fires it', async () => {
  const ctx = await setupTest();

  expect(ctx.tickers.readDelays()).toMatchObject({
    idle: 2000,
    governor: expect.any(Number),
  });
});

test('it re-adopts a running VM in the impd that restartImpd starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [before] = await listStoredImps(ctx.db);

  await ctx.restartImpd();

  const [after] = await listStoredImps(ctx.db);

  invariant(before);

  expect(after).toMatchObject({ state: 'running', vmID: before.vmID });
});

test('it starts the impd that restartImpd starts with the settings an earlier restart changed, and records the namespace each slot setup builds', async () => {
  const ctx = await setupTest();

  await ctx.restartImpd(undefined, {
    env: { IMP_GUEST_NETNS: 'true', IMP_SUBNET: '10.77.0.0/16' },
  });

  await ctx.restartImpd();
  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  expect(ctx.netnsPlans.map((plan) => plan.outsideIp)).toStrictEqual(['10.77.0.2']);
});

test('it serves the impd that restartImpd starts on the port of the one it replaced', async () => {
  const ctx = await setupTest();

  const replaced = ctx.url;

  await ctx.restartImpd();

  const response = await fetch(`${replaced}/health`);

  expect(ctx.url).toBe(replaced);
  expect(response.status).toBe(200);
});

test('it has its data dir removed by the stack', async () => {
  const ctx = await setupTest();

  await ctx.stack.disposeAsync();

  expect(existsSync(ctx.dataDir)).toBeFalse();
});

test('it releases the resolver when the stack closes during an interrupted restart', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const port = claimFreePorts(1).take();
  const env = { IMP_EGRESS_DNS_PORT: String(port) };
  const killer = buildOperationKiller({ everyTable: true, stopAt: 1, moment: 'before-commit' });
  const next = { wrap: (db: Parameters<typeof killer.wrap>[0]) => db };

  const harness = await startTestImpd(stack, { env, wrapDatabase: (db) => next.wrap(db) });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'maple' });

  next.wrap = killer.wrap;

  ignoreRejection(harness.restartImpd(), 'the interrupted start never finishes');

  await killer.stopped;

  await stack.disposeAsync();

  const replacement = new AsyncDisposableStack();

  onTestFinished(() => replacement.disposeAsync());

  const started = await startTestImpd(replacement, { env });

  expect(started.impd.isStarted()).toBeTrue();
});

test('it names its own data dir with the PID and PID namespace of the test process', async () => {
  const owner = readRunOwner();

  const ctx = await setupTest();

  expect(basename(ctx.dataDir)).toStartWith(
    `pid${String(owner.pid)}-ns${owner.namespace}-impd-test-`,
  );
});

test('it has its database closed by the stack', async () => {
  const ctx = await setupTest();

  await ctx.stack.disposeAsync();

  await expect(listStoredImps(ctx.db)).rejects.toThrow();
});

test('it keeps a data dir the caller passed', async () => {
  // registered first, so the impd stops before its data dir goes
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const prefix = formatRunPrefix(readRunOwner());

  const dataDir = await mkdtemp(join(tmpdir(), `${prefix}test-imps-`));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  await startTestImpd(stack, { dataDir });

  await stack.disposeAsync();

  expect(existsSync(dataDir)).toBeTrue();
});

test('it has its data dir removed by the stack after a setup step throws', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const seen: string[] = [];

  await expect(
    startTestImpd(stack, {
      createStorage: (dataDir) => {
        seen.push(dataDir);
        throw new Error('no storage');
      },
    }),
  ).rejects.toMatchObject({ message: 'no storage' });

  await stack.disposeAsync();

  expect(seen.map((dataDir) => existsSync(dataDir))).toStrictEqual([false]);
});

test('it finishes a running template build before it removes its data dir', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const logs: string[] = [];

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    onLog: (message) => {
      logs.push(message);
    },
  });

  await harness.createTestImage('ubuntu');

  const held = harness.fake.hold('template');

  // the first release once the stack unwinds; the harness's own wait
  // for the build comes after it
  stack.defer(() => {
    held.release();
  });

  // the second boot of a shape builds its template in the background
  await harness.imps.createImp({ name: 'once', vcpus: 1, memoryMib: 256 });
  await harness.imps.createImp({ name: 'first', vcpus: 1, memoryMib: 256 });

  await held.reached;

  await stack.disposeAsync();

  const builtAt = logs.findIndex((line) =>
    /^INFO impd\.boot boot template \w+ built in/u.test(line),
  );

  expect(builtAt).toBeGreaterThanOrEqual(0);
  expect(builtAt).toBeLessThan(logs.indexOf('test harness: database closed'));
  expect(existsSync(harness.dataDir)).toBeFalse();
});

test('it serves the API on loopback only', async () => {
  const ctx = await setupTest();

  expect(ctx.impd.app.server?.hostname).toBe('127.0.0.1');
});

test('it serves the API on the address that its boundaries name', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { boundaries: { apiHostname: '127.0.0.2' } });

  expect(harness.impd.app.server?.hostname).toBe('127.0.0.2');
});

test('it parks a boot the replaced impd had hung, so the boot never finishes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.queue('boot', 'hang');

  ignoreRejection(
    ctx.imps.createImp({ name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(1);
  });

  await ctx.restartImpd();

  await waitFor(() => {
    expect(ctx.fake.countParkedCalls()).toBe(1);
  });
});

test('it releases a hung template build before it waits for the build', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await harness.createTestImage('ubuntu');

  harness.fake.queue('template', 'hang');

  // the second boot of a shape builds its template in the background
  await harness.imps.createImp({ name: 'once', vcpus: 1, memoryMib: 256 });
  await harness.imps.createImp({ name: 'first', vcpus: 1, memoryMib: 256 });

  await waitFor(() => {
    expect(harness.fake.countHungCalls()).toBe(1);
  });

  await stack.disposeAsync();

  expect(existsSync(harness.dataDir)).toBeFalse();
});

test('it never waits for the template build of an impd that restartImpd replaced', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await harness.createTestImage('ubuntu');

  const held = harness.fake.hold('template');

  stack.defer(() => {
    held.release();
  });

  // the second boot of a shape builds its template in the background
  await harness.imps.createImp({ name: 'once', vcpus: 1, memoryMib: 256 });
  await harness.imps.createImp({ name: 'first', vcpus: 1, memoryMib: 256 });

  await held.reached;

  await harness.restartImpd();

  held.release();

  await waitFor(() => {
    expect(harness.fake.countParkedCalls()).toBe(1);
  });

  await stack.disposeAsync();

  expect(existsSync(harness.dataDir)).toBeFalse();
});

test('it settles the template build of a replaced impd before it closes the database', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const logs: string[] = [];

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    onLog: (message) => {
      logs.push(message);
    },
  });

  await harness.createTestImage('ubuntu');

  // the second boot of a shape builds its template in the background
  await harness.imps.createImp({ name: 'once', vcpus: 1, memoryMib: 256 });
  await harness.imps.createImp({ name: 'first', vcpus: 1, memoryMib: 256 });

  await waitFor(() => {
    expect(harness.fake.templateBuilds).toHaveLength(1);
  });

  // the next impd's startup may remove the build's work dir as a build cut short, so the
  // build either finishes or fails
  await harness.restartImpd();
  await stack.disposeAsync();

  const settledAt = logs.findIndex((line) =>
    /^(?:INFO impd\.boot boot template \w+ built in|WARNING impd\.boot boot template \w+ build failed)/u.test(
      line,
    ),
  );

  expect(settledAt).toBeGreaterThanOrEqual(0);
  expect(settledAt).toBeLessThan(logs.indexOf('test harness: database closed'));
  expect(existsSync(harness.dataDir)).toBeFalse();
});

test('it moves a frozen clock when the test advances it', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { frozenClockMs: 1_000_000 });

  harness.advance(500);

  expect(harness.now()).toBe(1_000_500);
});

test('it freezes the clock at the time the test sets', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { frozenClockMs: 1_000_000 });

  harness.advance(500);
  harness.setClock(2_000_000);

  expect(harness.now()).toBe(2_000_000);
});

test('it fires a timer at its due time when a sleep moved the clock before the test advance', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { frozenClockMs: 1_000_000 });

  const firedAt: number[] = [];

  harness.clock.schedule(() => {
    firedAt.push(harness.now());
  }, 10_000);

  await harness.clock.sleep(250);

  harness.advance(9750);

  expect(firedAt).toStrictEqual([1_010_000]);
});

test('it moves a frozen clock by the pauses of a young guest wait', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '300' },
    frozenClockMs: 1_000_000,
  });

  await harness.createTestImage('ubuntu');

  const imp = await harness.imps.createImp({ name: 'dev' });

  harness.fake.setGuestUptime(100);

  await harness.imps.sleepImp({ id: imp.id, by: 'impd' });

  expect(harness.now()).toBe(1_000_200);
});

test('it moves a frozen clock by the polls of an unplug that stalls at a sleep', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { frozenClockMs: 1_000_000 });

  await harness.createTestImage('ubuntu');

  const created = await createReadyImp(harness.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 1024,
  });

  harness.fake.guestMemory.set(buildImpPaths(harness.dataDir, created.id).directory, {
    baseMib: 256,
    pluggedMib: 512,
    requestedMib: 512,
    usedMib: 100,
    unplugFloorMib: 512,
  });

  await harness.client.imps.sleep({ name: 'dev' });

  expect(harness.now()).toBe(1_000_500);
});

test('it reads the disk space a test boundary gives', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    boundaries: {
      readDiskSpace: () => Promise.resolve({ usedBytes: 1024 ** 4, availableBytes: 0 }),
    },
  });

  await harness.createTestImage('ubuntu');

  await expect(
    createReadyImp(harness.client, { name: 'dev', image: 'ubuntu' }),
  ).rejects.toMatchObject({
    code: 'DISK_FULL',
  });
});

test('it adopts a VM whose first state probe fails, with no test advance', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.queue('vmState', 'fail');

  await ctx.restartImpd();

  const [imp] = await listStoredImps(ctx.db);

  expect(imp?.state).toBe('running');
}, 5000);

test('it refreshes the disk usage when the test advances the clock past the refresh delay', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  let measures = 0;

  const harness = await startTestImpd(stack, {
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      });

      return {
        ...storage,
        measureUsage: (...args) => {
          measures += 1;

          return storage.measureUsage(...args);
        },
      };
    },
  });

  harness.advance(10_000);

  await waitFor(() => {
    expect(measures).toBeGreaterThan(0);
  });
});

test('it hands the fetch that a test boundary gives to impd', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'impd-fetch-'));

  const oauthFile = join(dataDir, 'oauth.json');

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  await writeFile(oauthFile, JSON.stringify({ clientId: 'id', clientSecret: 'secret' }), {
    mode: 0o600,
  });

  const stubFetch = buildStubFetch(() => new Response('{}', { status: 500 }));

  const harness = await startTestImpd(stack, {
    dataDir,
    env: {
      TAILSCALE_AUTHKEY: 'tskey-auth-test',
      IMP_TAILNET_NAMES: '1',
      IMP_TAILNET_OAUTH_FILE: oauthFile,
    },
    boundaries: {
      readTailscale: () =>
        Promise.resolve({
          state: 'Running',
          hostname: 'host',
          dnsName: 'host.tail1234.ts.net.',
          ip: '100.64.0.1',
          ips: ['100.64.0.1'],
        }),
      fetch: stubFetch,

      // the tailnet names pass reads `tailscale serve status` before it calls the Tailscale API,
      // and a CI host has no tailscale
      runCommand: () => Promise.resolve({ exitCode: 0, stdout: '{}', stderr: '' }),
    },
  });

  await harness.createTestImage('ubuntu');
  await harness.imps.createImp({ name: 'dev' });
  await harness.client.imps.remove({ name: 'dev' }).catch(() => {});

  await waitFor(() => {
    expect(stubFetch).toHaveBeenCalled();
  });
});

test('it dates the broker CA by the broker clock that a test sets', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { brokerNow: () => Date.UTC(2026, 0, 2) });

  const ca = new X509Certificate(readFileSync(join(harness.dataDir, 'broker/ca/ca.pem'), 'utf8'));

  expect(new Date(ca.validFrom)).toStrictEqual(new Date(Date.UTC(2026, 0, 1)));
});

test('it gives the data dir that its env names the broker CA of the other test impds', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'imp-env-data-dir-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const first = await startTestImpd(stack);

  await startTestImpd(stack, { env: { IMP_DATA_DIR: dataDir } });

  expect(readFileSync(join(dataDir, 'broker/ca/ca.pem'), 'utf8')).toStrictEqual(
    readFileSync(join(first.dataDir, 'broker/ca/ca.pem'), 'utf8'),
  );
});
