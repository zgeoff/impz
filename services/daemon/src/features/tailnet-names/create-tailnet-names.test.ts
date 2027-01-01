import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createStubBindMounts } from '@impz/testing/stand-in/vm/create-stub-bind-mounts';
import { ignoreRejection } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { countSlots, deriveSlotAddress } from '../../core/drivers/network/derive-slot-address';
import { readImpByName } from '../../core/rows/list-imps';
import { createImpFollowers } from '../../core/state/create-imp-followers';
import { listCoreImps } from '../../core/write-imp/read-core-imp';
import { buildImpdLog } from '../../impd/build-impd-log';
import { waitWithin } from '../../platform/process/wait-within';
import type { TailscaleStatus } from '../../services/access/auth/tailscale-status';
import { createForwardedPeers } from '../../services/wake-proxy/forwarded-peers';
import { buildStubTailscaleServe } from '../../test-utils/features/build-stub-tailscale-serve';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/features/create-move-hosts';
import { createStubTailscaleApi } from '../../test-utils/features/create-stub-tailscale-api';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { startTestWakeProxy } from '../../test-utils/services/start-test-wake-proxy';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { SERVICE_TAG, createTailnetNames } from './create-tailnet-names';
import type { TailnetNamesDeps } from './create-tailnet-names';
import { isSlotTarget } from './is-slot-target';
import { parseServeStatus } from './read-serve-ports';
import { serveTailnetSockets } from './serve-tailnet-sockets';
import { createServiceServe } from './service-serve';
import { createServicesApi } from './services-api';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const tailscale = buildStubTailscaleServe();
  const tailscaleStatus = Promise.withResolvers<TailscaleStatus>();
  const readTailscale = mock(() => tailscaleStatus.promise);

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    boundaries: {
      readTailscale,

      runCommand: tailscale.run,
    },
  });

  const tailscaleApi = createStubTailscaleApi({
    client: { clientId: 'kExample', clientSecret: 'secret' },
  });

  network.use(...tailscaleApi.handlers);

  const proxy = startTestWakeProxy({
    config: harness.config,
    db: harness.db,
    imps: harness.impd.imps,
    peers: createForwardedPeers(Date.now),
    ports: { proxy: 0, slot: () => 0 },
  });

  stack.defer(() => proxy.stop());

  const sockets = serveTailnetSockets({
    settings: { dataDir: harness.dataDir, prefix: '' },
    listen: proxy.listen,
    log: buildImpdLog('proxy'),
  });

  stack.defer(() => sockets.stopSockets());

  const activity = { isBusy: () => false, uses: () => ({}) };
  const clock = createFakeClock();

  const stopping = new AbortController();

  const slotPorts = { first: harness.config.portBase, count: countSlots(harness.config.subnet) };

  const namesDeps: TailnetNamesDeps = {
    prefix: '',
    dataDir: harness.dataDir,
    hostID: 'host-a',
    imps: {
      listImps: (which) => listCoreImps(harness.db, which, activity),
      followImps: createImpFollowers(harness.db, activity).followImps,
    },
    api: createServicesApi({
      fetch,
      readCredential: () => ({ clientId: 'kExample', clientSecret: 'secret' }),
      now: clock.now,
    }),
    serve: createServiceServe(tailscale.runChecked, (json) => parseServeStatus(json).services),
    sockets,
    isSlotTarget: (target) => isSlotTarget(target, slotPorts),
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
    waitWithin: (work, durationMs) => waitWithin(work, durationMs, clock.schedule),
    log: buildImpdLog('tailnet'),
    stopping: stopping.signal,
  };

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, {
    stack,
    proxy,
    clock,
    stopping,
    tailscaleApi,
    tailscale,
    tailscaleStatus,
    readTailscale,
    logs: captureImpdLogs(),
    namesDeps,

    // what an impd from before the sockets served a service to, for the first slot
    slotTarget: `http://127.0.0.1:${String(deriveSlotAddress(0, harness.config).tailnetPort)}`,
  });
}

test('it claims a service of this host’s for each imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const stored: unknown[] = ctx.tailscaleApi.services.all();

  expect(stored).toStrictEqual([
    {
      name: 'svc:box',
      comment: 'imp host host-a',
      ports: ['tcp:80', 'tcp:443'],
      tags: [SERVICE_TAG],
    },
  ]);
});

test('it reads the service again before it writes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(
    ctx.tailscaleApi.requests.map((request) => `${request.method} ${request.path}`),
  ).toStrictEqual([
    'POST /oauth/token',
    'GET /tailnet/-/services',
    'GET /tailnet/-/services/svc%3Abox',
    'PUT /tailnet/-/services/svc%3Abox',
  ]);
});

test('it serves each imp’s service to the socket impd serves for that imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;
  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it rewrites a service that holds the port target of an earlier impd', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const old = ctx.slotTarget;

  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--http=80', old]);
  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--https=443', old]);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it resets a service that holds an extra mount beside its two / handlers', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;

  for (const flag of ['--http=80', '--https=443']) {
    await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', flag, target]);
  }

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:box',
    '--https=443',
    '--set-path=/admin',
    'http://127.0.0.1:9',
  ]);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it moves a service of an earlier impd to its imp’s socket in place, with no clear', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const old = ctx.slotTarget;

  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--http=80', old]);
  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--https=443', old]);

  const callsBefore = ctx.tailscale.calls.length;
  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(
    ctx.tailscale.calls.slice(callsBefore).filter((call) => call.includes('clear')),
  ).toStrictEqual([]);
});

test('it clears the service of a gone imp that an earlier impd pointed at a slot, though the API fails', async () => {
  const ctx = await setupTest();

  const old = ctx.slotTarget;

  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:gone', '--http=80', old]);
  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:gone', '--https=443', old]);

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(new Map());
});

test('it clears a gone imp’s service that holds a slot target beside another handler, though the API fails', async () => {
  const ctx = await setupTest();

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:gone',
    '--http=80',
    ctx.slotTarget,
  ]);

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:gone',
    '--https=443',
    'http://127.0.0.1:9',
  ]);

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(new Map());
});

test('it resets a service that holds a / handler on another port beside its two', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;

  for (const flag of ['--http=80', '--https=443', '--https=8443']) {
    await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', flag, target]);
  }

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it leaves no service with one handler when tailscaled refuses every write after the first', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;

  ctx.tailscale.failWritesAfter(1, 'tailscaled refused the write');

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it keeps a service as it was when tailscaled refuses its write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  ctx.tailscale.failWritesAfter(0, 'tailscaled refused the write');

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(new Map());

  const status = await names.readHostInfo();

  expect(status.failed).toStrictEqual([
    {
      imp: 'box',
      service: 'svc:box',
      error: expect.stringContaining('tailscaled refused the write'),
    },
  ]);
});

test('it clears, and never writes, a mixed serve config for an imp’s service that another host owns', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.tailscaleApi.services.create({
    name: 'svc:box',
    comment: 'imp host host-b',
    tags: [SERVICE_TAG],
  });

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:box',
    '--http=80',
    ctx.slotTarget,
  ]);

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:box',
    '--https=443',
    'http://127.0.0.1:9',
  ]);

  const callsBefore = ctx.tailscale.calls.length;
  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  const writes = ctx.tailscale.calls
    .slice(callsBefore)
    .filter((call) => call.some((arg) => arg.startsWith('--http') || arg === 'set-config'));

  expect(served).toStrictEqual(new Map());
  expect(writes).toStrictEqual([]);
});

test('it rewrites a service whose HTTP and HTTPS listeners are swapped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const target = `unix:${buildTailnetSocketPath(ctx.dataDir, imp.id, 'svc:box')}`;

  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--https=80', target]);
  await ctx.tailscale.runChecked(['tailscale', 'serve', '--service=svc:box', '--http=443', target]);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it clears a service whose socket goes away while the service is written', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const real = ctx.namesDeps.serve;
  const gone = { value: false };

  const names = createTailnetNames({
    ...ctx.namesDeps,
    serve: {
      ...real,
      writeServe: async (service, target) => {
        await real.writeServe(service, target);

        gone.value = true;
      },
    },
    sockets: {
      ...ctx.namesDeps.sockets,
      readSocketPath: (id) => (gone.value ? null : ctx.namesDeps.sockets.readSocketPath(id)),
    },
  });

  await names.loops[0].run();

  const served = await real.readServed();

  expect(served).toStrictEqual(new Map());

  const status = await names.readHostInfo();

  expect(status.failed).toStrictEqual([
    {
      imp: 'box',
      service: 'svc:box',
      error: 'impd stopped serving the socket for svc:box while the service was written',
    },
  ]);
});

test('it writes no target for an imp whose socket impd does not serve', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    sockets: { ...ctx.namesDeps.sockets, readSocketPath: () => null },
  });

  await names.loops[0].run();

  const status = await names.readHostInfo();

  expect(status.failed).toStrictEqual([
    { imp: 'box', service: 'svc:box', error: 'impd does not serve the socket for svc:box yet' },
  ]);

  expect(ctx.tailscale.calls.filter((call) => call.includes('--http=80'))).toStrictEqual([]);
});

test('it writes the service before it serves it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const servedAtWrite = mock<(calls: readonly (readonly string[])[]) => void>();

  network.use(
    http.put('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () => {
      servedAtWrite([...ctx.tailscale.calls]);
    }),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(servedAtWrite).toHaveBeenCalledExactlyOnceWith([
    ['tailscale', 'serve', 'status', '--json'],
  ]);
});

test('it gives a live name its https URL on the tailnet', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const box = { id: created.id, project: created.project ?? null, name: created.name };
  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(names.readUrl(box)).toBe('https://box.tail1234.ts.net');
});

test('it gives no URL while the tailnet suffix is unknown', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const box = { id: created.id, project: created.project ?? null, name: created.name };

  const names = createTailnetNames({
    ...ctx.namesDeps,
    readSuffix: () => Promise.resolve(null),
  });

  await names.loops[0].run();

  expect(names.readUrl(box)).toBeNull();
});

test('it counts each live name in its status', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await expect(names.readHostInfo()).resolves.toStrictEqual({ live: 1, failed: [] });
});

test('it logs a name once when it goes live', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await names.loops[0].run();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    'INFO impd.tailnet imp=box tailnet names: named svc:box',
  ]);
});

test('it only lists the services on a pass that finds everything in place', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const before = ctx.tailscaleApi.requests.length;
  const servedBefore = ctx.tailscale.calls.length;

  await names.loops[0].run();

  expect(
    ctx.tailscaleApi.requests.slice(before).map((request) => `${request.method} ${request.path}`),
  ).toStrictEqual(['GET /tailnet/-/services']);

  expect(ctx.tailscale.calls.slice(servedBefore)).toStrictEqual([
    ['tailscale', 'serve', 'status', '--json'],
  ]);
});

test('it never writes over a service by that name that another owner holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.tailscaleApi.services.create({ name: 'svc:box', comment: 'the web team', tags: [] });

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(ctx.tailscaleApi.requests.map((request) => request.method)).not.toContain('PUT');

  expect(
    ctx.tailscaleApi.services.findFirst((query) => query.where({ name: 'svc:box' })),
  ).toMatchObject({
    comment: 'the web team',
  });
});

test('it fails a name another owner holds, and gives it no URL', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.tailscaleApi.services.create({ name: 'svc:box', comment: 'the web team', tags: [] });

  await ctx.tailscaleApi.services.create({
    name: 'svc:web',
    comment: 'imp host host-b',
    tags: [SERVICE_TAG],
  });

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const box = { id: created.id, project: created.project ?? null, name: created.name };

  await createReadyImp(ctx.client, { name: 'web' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(names.readUrl(box)).toBeNull();

  await expect(names.readHostInfo()).resolves.toStrictEqual({
    live: 0,
    failed: [
      {
        imp: 'box',
        service: 'svc:box',
        error:
          'svc:box exists and this host does not own it: remove that service from the tailnet, or give the imp another project',
      },
      {
        imp: 'web',
        service: 'svc:web',
        error:
          'svc:web exists and this host does not own it: remove that service from the tailnet, or give the imp another project',
      },
    ],
  });
});

test('it fails a name whose service appears after the list, and never writes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.tailscaleApi.services.create({ name: 'svc:box', comment: 'someone else', tags: [] });

  await createReadyImp(ctx.client, { name: 'box' });

  network.use(
    http.get(
      'https://api.tailscale.com/api/v2/tailnet/-/services',
      () => HttpResponse.json({ vipServices: [] }),
      { once: true },
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const status = await names.readHostInfo();

  expect(status.failed).toStrictEqual([
    {
      imp: 'box',
      service: 'svc:box',
      error:
        'svc:box exists and this host does not own it: remove that service from the tailnet, or give the imp another project',
    },
  ]);

  expect(ctx.tailscaleApi.requests.map((request) => request.method)).not.toContain('PUT');
});

test('it clears a destroyed imp’s serve config, then deletes its service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });

  const lastServeAtDelete = mock<(argv: readonly string[] | undefined) => void>();

  network.use(
    http.delete('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () => {
      lastServeAtDelete(ctx.tailscale.calls.at(-1));
    }),
  );

  await names.loops[0].run();

  expect(lastServeAtDelete).toHaveBeenCalledExactlyOnceWith([
    'tailscale',
    'serve',
    'clear',
    'svc:box',
  ]);

  expect(ctx.tailscaleApi.services.count()).toBe(0);
});

test('it counts no live name once its imp is destroyed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });
  await names.loops[0].run();

  await expect(names.readHostInfo()).resolves.toStrictEqual({ live: 0, failed: [] });
});

test('it logs the removal of a service no imp has', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });
  await names.loops[0].run();

  expect(ctx.logs.at(-1)).toBe(
    'INFO impd.tailnet tailnet names: removed svc:box, which no imp has',
  );
});

test('it never removes another host’s, another owner’s or an untagged service', async () => {
  const ctx = await setupTest();

  await ctx.tailscaleApi.services.create({
    name: 'svc:other',
    comment: 'imp host host-b',
    tags: [SERVICE_TAG],
  });

  await ctx.tailscaleApi.services.create({ name: 'svc:team', comment: 'the web team', tags: [] });

  await ctx.tailscaleApi.services.create({
    name: 'svc:untagged',
    comment: 'imp host host-a',
    tags: [],
  });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toIncludeSameMembers([
    'svc:other',
    'svc:team',
    'svc:untagged',
  ]);
});

test('it keeps a moving imp’s service while the move sends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await updateImpMove(ctx.db, imp.id, 'sending');

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.count()).toBe(1);
});

test('it neither writes nor clears a moving imp’s service while the move sends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await updateImpMove(ctx.db, imp.id, 'sending');

  const requestsBefore = ctx.tailscaleApi.requests.length;
  const servedBefore = ctx.tailscale.calls.length;

  await names.loops[0].run();

  expect(
    ctx.tailscaleApi.requests
      .slice(requestsBefore)
      .map((request) => `${request.method} ${request.path}`),
  ).toStrictEqual(['GET /tailnet/-/services']);

  expect(ctx.tailscale.calls.slice(servedBefore)).toStrictEqual([
    ['tailscale', 'serve', 'status', '--json'],
  ]);
});

test('it removes a moved imp’s service once the target holds a verified copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await updateImpMove(ctx.db, imp.id, 'sending');
  await updateImpMove(ctx.db, imp.id, 'moved');

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.count()).toBe(0);
});

test('it never removes a service another host claimed for an imp it no longer has', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const first = createTailnetNames(ctx.namesDeps);

  await first.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });

  const second = createTailnetNames({ ...ctx.namesDeps, hostID: 'host-b' });

  await second.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual(['svc:box']);
});

test('it fails every name with the error while the API is down', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await expect(names.readHostInfo()).resolves.toStrictEqual({
    live: 0,
    failed: [
      {
        imp: 'box',
        service: 'svc:box',
        error: 'Tailscale GET /tailnet/-/services: 503 unavailable',
      },
    ],
  });
});

test('it logs a pass that an imp change starts while tailscaled is down', async () => {
  updateEnv('IMP_TAILNET_NAMES', '1');
  updateEnv('IMP_TAILSCALE_NODE', '1');

  const ctx = await setupTest();

  await waitFor(() => {
    expect(ctx.readTailscale).toHaveBeenCalled();
  });

  ctx.tailscaleStatus.reject(new Error('tailscaled is down'));

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const failure = await waitFor(() => {
    const line = ctx.logs.find((each) => each.includes('the pass failed'));

    invariant(line !== undefined);

    return line;
  });

  expect(failure).toBe('WARNING impd.tailnet tailnet names: the pass failed: tailscaled is down');
});

test('it logs a failure once while it stays the same', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await names.loops[0].run();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    'WARNING impd.tailnet imp=box tailnet names: Tailscale GET /tailnet/-/services: 503 unavailable',
  ]);
});

test('it brings a name back on the pass after an outage ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  network.use(
    http.get(
      'https://api.tailscale.com/api/v2/tailnet/-/services',
      () => HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
      { once: true },
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const duringOutage = await names.readHostInfo();

  await names.loops[0].run();

  expect(duringOutage.live).toBe(0);

  await expect(names.readHostInfo()).resolves.toStrictEqual({ live: 1, failed: [] });
});

test('it fails only the imp whose name a device holds, and keeps that imp running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  network.use(
    http.put('https://api.tailscale.com/api/v2/tailnet/-/services/svc%3Alaptop', () =>
      HttpResponse.json({ message: 'name in use by a machine' }, { status: 400 }),
    ),
  );

  await createReadyImp(ctx.client, { name: 'laptop' });
  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const laptop = await readImpByName(ctx.db, 'laptop');

  await expect(names.readHostInfo()).resolves.toStrictEqual({
    live: 1,
    failed: [
      {
        imp: 'laptop',
        service: 'svc:laptop',
        error: 'Tailscale PUT /tailnet/-/services/svc%3Alaptop: 400 name in use by a machine',
      },
    ],
  });

  expect(laptop?.state).toBe('running');
});

test('it clears serve config for a service gone from the tailnet', async () => {
  const ctx = await setupTest();

  await ctx.tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:gone',
    '--http=80',
    'http://127.0.0.1:9',
  ]);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(ctx.tailscale.calls.at(-1)).toStrictEqual(['tailscale', 'serve', 'clear', 'svc:gone']);
});

test('it logs a removal that fails, and goes on with the pass', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });

  network.use(
    http.delete('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () =>
      HttpResponse.json({ message: 'forbidden' }, { status: 403 }),
    ),
  );

  await names.loops[0].run();

  expect(ctx.logs.at(-1)).toBe(
    'WARNING impd.tailnet tailnet names: cleaning up svc:box: Tailscale DELETE /tailnet/-/services/svc%3Abox: 403 forbidden',
  );
});

test('it shows an imp’s service URL once its name is live', async () => {
  updateEnv('IMP_TAILNET_NAMES', '1');
  updateEnv('IMP_TAILSCALE_NODE', '1');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.tailscaleStatus.resolve({
    state: 'Running',
    hostname: 'imp-host',
    dnsName: 'imp-host.tail1234.ts.net',
    ip: null,
    ips: [],
  });

  const oauthFile = ctx.config.tailnetNames?.oauthFile;

  invariant(oauthFile !== undefined);

  await mkdir(dirname(oauthFile), { recursive: true });

  await writeFile(oauthFile, JSON.stringify({ clientId: 'kExample', clientSecret: 'secret' }), {
    mode: 0o600,
  });

  await createReadyImp(ctx.client, { name: 'box' });

  await waitFor(async () => {
    const urls = await ctx.client.imps.url({ name: 'box' });

    expect(urls.addresses).toContainEqual({
      kind: 'tailnet-name',
      url: 'https://box.tail1234.ts.net',
      service: null,
    });
  });
});

test('it takes the name of an imp away before the host that takes the imp hears that it may', async () => {
  const tailscale = buildStubTailscaleServe();

  const api = createStubTailscaleApi({
    client: { clientId: 'kExample', clientSecret: 'secret' },
  });

  network.use(...api.handlers);

  const namesAtAnswer: number[] = [];

  const hosts = await setupMoveHosts({
    source: {
      env: { IMP_TAILNET_NAMES: '1', IMP_TAILSCALE_NODE: '1' },
      boundaries: {
        runCommand: createStubBindMounts(tailscale.run),
        readTailscale: () =>
          Promise.resolve({
            state: 'Running',
            hostname: 'imp-host',
            dnsName: 'imp-host.tail1234.ts.net',
            ip: null,
            ips: [],
          }),
      },
    },
    targetHook: async (request, forward) => {
      const answer = await forward(request);

      if (request.url.endsWith('/move/accept')) {
        namesAtAnswer.push(api.services.all().length);
      }

      return answer;
    },
  });

  const oauthFile = hosts.source.config.tailnetNames?.oauthFile;

  invariant(oauthFile !== undefined);

  await mkdir(dirname(oauthFile), { recursive: true });

  await writeFile(oauthFile, JSON.stringify({ clientId: 'kExample', clientSecret: 'secret' }), {
    mode: 0o600,
  });

  await createUbuntuImage(hosts.source);
  await createReadyImp(hosts.source.client, { name: 'box', image: 'ubuntu' });

  await waitFor(async () => {
    const urls = await hosts.source.client.imps.url({ name: 'box' });

    expect(urls.addresses.map((each) => each.url)).toContain('https://box.tail1234.ts.net');
  });

  await hosts.runMove('box', true);

  expect(namesAtAnswer).toStrictEqual([0]);
});

test('it shows no service URL before the name is live', async () => {
  updateEnv('IMP_TAILNET_NAMES', '1');
  updateEnv('IMP_TAILSCALE_NODE', '1');

  const ctx = await setupTest();

  ctx.tailscaleStatus.resolve({
    state: 'Running',
    hostname: 'imp-host',
    dnsName: 'imp-host.tail1234.ts.net',
    ip: null,
    ips: [],
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const failure = await waitFor(() => {
    const line = ctx.logs.find((each) =>
      each.startsWith('WARNING impd.tailnet imp=box tailnet names: '),
    );

    invariant(line !== undefined);

    return line;
  });

  const urls = await ctx.client.imps.url({ name: 'box' });

  expect(failure).toStartWith('WARNING impd.tailnet imp=box tailnet names: ENOENT');
  expect(urls.addresses.map((each) => each.kind)).toStrictEqual(['local', 'tailnet']);
});

test('it names the service of an imp in a project by its host label', async () => {
  const ctx = await setupTest();
  const pr = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual([
    'svc:pr-142--shop',
  ]);

  expect(names.readUrl(pr)).toBe('https://pr-142--shop.tail1234.ts.net');
});

test('it gives no URL for a moved imp until its new name is published, then removes the old service', async () => {
  const ctx = await setupTest();
  const pr = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const updated = await ctx.client.imps.update({ name: pr.id, project: 'blog' });

  const moved = { id: updated.id, project: updated.project ?? null, name: updated.name };

  // no pass has run since the move, so the last published name is the one the imp left
  const beforePass = names.readUrl(moved);

  await names.loops[0].run();

  expect([beforePass, names.readUrl(moved)]).toStrictEqual([
    null,
    'https://pr-142--blog.tail1234.ts.net',
  ]);

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual([
    'svc:pr-142--blog',
  ]);
});

test('it gives each of two imps of one name in different projects a service of its own', async () => {
  const ctx = await setupTest();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  const blog = await seedProjectImp(ctx, { name: 'pr-142', project: 'blog' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect([shop, blog].map((imp) => names.readUrl(imp))).toStrictEqual([
    'https://pr-142--shop.tail1234.ts.net',
    'https://pr-142--blog.tail1234.ts.net',
  ]);

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toIncludeSameMembers([
    'svc:pr-142--shop',
    'svc:pr-142--blog',
  ]);
});

test('it gives an imp whose service name passes the tailnet limit no service, and logs why', async () => {
  const ctx = await setupTest();
  const long = await seedProjectImp(ctx, { name: 'a'.repeat(31), project: 'b'.repeat(30) });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    prefix: 'imp-',
  });

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(long)).toBeNull();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    expect.stringContaining('is longer than the 63 characters a tailnet allows'),
  ]);
});

test('it gives no service to either of two imps that share a host label', async () => {
  const ctx = await setupTest();
  const plain = await seedProjectImp(ctx, { name: 'forge--yard' });
  const other = await seedProjectImp(ctx, { name: 'incoming' });

  // a row from before impd refused a shared label
  await runSql(ctx.db, "UPDATE imps SET name = 'forge', project = 'yard' WHERE id = ?", [other.id]);

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const status = await names.readHostInfo();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(plain)).toBeNull();
  expect(status.live).toBe(0);
});

test('it gives an imp whose service name would end in a hyphen no service, and logs why', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'forge-' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(imp)).toBeNull();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    expect.stringContaining('ends in a hyphen'),
  ]);
});

test('it keeps the service of an imp while another job holds the imp’s lock', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const box = await ctx.imps.createImp({ name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const gate = Promise.withResolvers<null>();

  onTestFinished(() => {
    gate.resolve(null);
  });

  const holding = ctx.imps.withImp({ kind: 'name', name: 'box' }, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(box.id)).toBeTrue();
  });

  await names.loops[0].run();

  const status = await names.readHostInfo();

  gate.resolve(null);

  await holding;

  expect(status).toStrictEqual({ live: 1, failed: [] });
  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual(['svc:box']);
});

test('it takes no name and removes none while tailscaled gives no name for the tailnet', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'box' });

  await ctx.tailscaleApi.services.create({
    name: 'svc:gone',
    comment: 'imp host host-a',
    tags: [SERVICE_TAG],
  });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    readSuffix: () => Promise.resolve(null),
  });

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual([
    'svc:gone',
  ]);

  await expect(names.readHostInfo()).resolves.toStrictEqual({
    live: 0,
    failed: [
      {
        imp: 'box',
        service: 'svc:box',
        error: 'tailscaled gives no name for the tailnet: check `tailscale status` on the host',
      },
    ],
  });
});

test('it leaves a service that an imp made during the pass now has', async () => {
  const ctx = await setupTest();

  await ctx.tailscaleApi.services.create({
    name: 'svc:box',
    comment: 'imp host host-a',
    tags: [SERVICE_TAG],
  });

  const listing = Promise.withResolvers<null>();
  const listed = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      listServices: async () => {
        listing.resolve(null);

        await listed.promise;

        return ctx.namesDeps.api.listServices();
      },
    },
  });

  const pass = names.loops[0].run();

  await listing.promise;
  await seedProjectImp(ctx, { name: 'box' });

  listed.resolve(null);

  await pass;

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual(['svc:box']);
});

test('it lets a name go before the hand-over is answered', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  await names.releaseName(box.id);

  const servedAfterFirst = await ctx.namesDeps.serve.readServed();

  const storedAfterFirst = ctx.tailscaleApi.services.count();

  // the new host has the name by the time a repeated call comes
  await ctx.tailscaleApi.services.create({
    name: 'svc:box',
    comment: 'imp host host-b',
    tags: [SERVICE_TAG],
  });

  await names.releaseName(box.id);

  expect([servedAfterFirst, storedAfterFirst]).toStrictEqual([new Map(), 0]);

  expect(ctx.tailscaleApi.services.all().map((service) => service.comment)).toStrictEqual([
    'imp host host-b',
  ]);
});

test('it puts no name back for an imp that was handed over', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const writeService = mock(ctx.namesDeps.api.writeService);
  const reached = Promise.withResolvers<null>();
  const gate = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: { ...ctx.namesDeps.api, writeService },
  });

  await names.loops[0].run();

  // gone from the tailnet, so the next pass writes it again
  await ctx.namesDeps.api.removeService('svc:box');

  writeService.mockImplementationOnce(async (definition) => {
    reached.resolve(null);

    await gate.promise;

    await ctx.namesDeps.api.writeService(definition);
  });

  const pass = names.loops[0].run();

  await reached.promise;
  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  const release = names.releaseName(box.id);

  // a release that did not wait for the pass would end here, before the pass writes
  await ctx.client.imps.list({});

  gate.resolve(null);

  await Promise.all([pass, release]);

  await expect(ctx.namesDeps.serve.readServed()).resolves.toStrictEqual(new Map());

  expect(ctx.tailscaleApi.services.count()).toBe(0);
});

test('it serves no name for an imp that was handed over while its service was written', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const reached = Promise.withResolvers<null>();
  const gate = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      writeService: async (definition) => {
        reached.resolve(null);

        await gate.promise;

        await ctx.namesDeps.api.writeService(definition);
      },
    },
  });

  const close = await names.open();

  ctx.stack.defer(close);

  await reached.promise;
  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  await waitFor(() => {
    expect(ctx.namesDeps.sockets.readSocketPath(box.id)).toBeNull();
  });

  const release = names.releaseName(box.id);

  // the hand-over is answered while the pass still writes
  ctx.clock.advance(20_000);

  await release;

  gate.resolve(null);

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'INFO impd.tailnet tailnet names: removed svc:box, which no imp has',
    );
  });

  expect(ctx.tailscale.calls.filter((call) => call.includes('set-config'))).toStrictEqual([]);
});

test('it serves no name once impd stops while the service is written', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      writeService: async (definition) => {
        await ctx.namesDeps.api.writeService(definition);

        ctx.stopping.abort();
      },
    },
  });

  await names.loops[0].run();

  expect(ctx.tailscale.calls.filter((call) => call.includes('set-config'))).toStrictEqual([]);
});

test('it leaves a service that another host took after the pass listed it', async () => {
  const ctx = await setupTest();

  await ctx.tailscaleApi.services.create({
    name: 'svc:box',
    comment: 'imp host host-b',
    tags: [SERVICE_TAG],
  });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      listServices: () =>
        Promise.resolve([{ name: 'svc:box', comment: 'imp host host-a', tags: [SERVICE_TAG] }]),
    },
  });

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.comment)).toStrictEqual([
    'imp host host-b',
  ]);
});

test('it leaves a service that an imp takes while the service is read before its removal', async () => {
  const ctx = await setupTest();

  await ctx.tailscaleApi.services.create({
    name: 'svc:box',
    comment: 'imp host host-a',
    tags: [SERVICE_TAG],
  });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      readService: async (service) => {
        const current = await ctx.namesDeps.api.readService(service);

        await seedProjectImp(ctx, { name: 'box' });

        return current;
      },
    },
  });

  await names.loops[0].run();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual(['svc:box']);
});

test('it clears no serve entry once impd stops during a removal', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      readService: async (service) => {
        const current = await ctx.namesDeps.api.readService(service);

        ctx.stopping.abort();

        return current;
      },
    },
  });

  await createTailnetNames(ctx.namesDeps).loops[0].run();

  await ctx.client.imps.remove({ name: 'box' });
  await names.loops[0].run();

  expect(ctx.tailscale.calls.filter((call) => call.includes('clear'))).toStrictEqual([]);
});

test('it logs an outage that goes on after the last imp leaves', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'box' });

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await ctx.client.imps.remove({ name: 'box' });
  await names.loops[0].run();

  expect(ctx.logs.at(-1)).toBe(
    'WARNING impd.tailnet tailnet names: no name can be removed now: Tailscale GET /tailnet/-/services: 503 unavailable',
  );
});

test('it logs an outage once on a host with no imp to name', async () => {
  const ctx = await setupTest();

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();
  await names.loops[0].run();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    'WARNING impd.tailnet tailnet names: no name can be removed now: Tailscale GET /tailnet/-/services: 503 unavailable',
  ]);
});

test('it removes the name of a handed-over imp that this impd has never named', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const before = createTailnetNames(ctx.namesDeps);

  await before.loops[0].run();

  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  const restarted = createTailnetNames(ctx.namesDeps);

  await restarted.releaseName(box.id);

  await expect(ctx.namesDeps.serve.readServed()).resolves.toStrictEqual(new Map());

  expect(ctx.tailscaleApi.services.count()).toBe(0);
});

test('it stops waiting for a release after 20 seconds, and logs it', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const asked = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      removeService: () => {
        asked.resolve(null);

        // an API that never answers
        return new Promise(() => {});
      },
    },
  });

  await names.loops[0].run();

  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  const release = names.releaseName(box.id);

  await asked.promise;

  ctx.clock.advance(20_000);

  await release;

  expect(ctx.logs.at(-1)).toBe(
    'WARNING impd.tailnet imp=box tailnet names: box is handed over before its name was released',
  );
});

test('it logs a release that cannot read the services of the tailnet', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  network.use(
    http.get('https://api.tailscale.com/api/v2/tailnet/-/services', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  const names = createTailnetNames(ctx.namesDeps);

  await names.releaseName(box.id);

  expect(ctx.logs.at(-1)).toBe(
    `WARNING impd.tailnet imp=${box.id} tailnet names: ${box.id} is handed over with its name not released: Tailscale GET /tailnet/-/services: 503 unavailable`,
  );
});

test('it logs a release that fails, and refuses nothing', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  await updateImpMove(ctx.db, box.id, 'sending');
  await updateImpMove(ctx.db, box.id, 'moved');

  network.use(
    http.delete('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () =>
      HttpResponse.json({ message: 'unavailable' }, { status: 503 }),
    ),
  );

  await names.releaseName(box.id);

  expect(ctx.logs.at(-1)).toBe(
    'WARNING impd.tailnet imp=box tailnet names: box is handed over with its name not released: Tailscale DELETE /tailnet/-/services/svc%3Abox: 503 unavailable',
  );
});

test.each<{
  step: string;
  hang: (deps: TailnetNamesDeps, reach: () => Promise<never>) => Partial<TailnetNamesDeps>;
}>([
  {
    step: 'the socket is open',
    hang: (deps, reach) => ({ api: { ...deps.api, readService: reach } }),
  },
  {
    step: 'the service is written',
    hang: (deps, reach) => ({ serve: { ...deps.serve, writeServe: reach } }),
  },
  {
    step: 'the serve entry is written',
    hang: (deps, reach) => ({
      serve: {
        ...deps.serve,
        writeServe: async (service, path) => {
          await deps.serve.writeServe(service, path);

          await reach();
        },
      },
    }),
  },
])('it goes on after a kill at each step of taking a name: $step', async (row) => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const reached = Promise.withResolvers<null>();

  // a pass that ends here for good stands for the killed impd
  const reach = (): Promise<never> => {
    reached.resolve(null);

    return new Promise(() => {});
  };

  const killed = createTailnetNames({ ...ctx.namesDeps, ...row.hang(ctx.namesDeps, reach) });

  ignoreRejection(killed.loops[0].run(), 'the killed pass never ends');

  await reached.promise;

  const sockets = serveTailnetSockets({
    settings: { dataDir: ctx.dataDir, prefix: '' },
    listen: ctx.proxy.listen,
    log: buildImpdLog('proxy'),
  });

  ctx.stack.defer(() => sockets.stopSockets());

  const next = createTailnetNames({ ...ctx.namesDeps, sockets });

  await next.loops[0].run();

  const path = buildTailnetSocketPath(ctx.dataDir, box.id, 'svc:box');
  const target = `unix:${path}`;

  expect(sockets.readSocketPath(box.id)).toBe(path);

  await expect(ctx.namesDeps.serve.readServed()).resolves.toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );

  expect(ctx.tailscaleApi.services.all().map((service) => service.comment)).toStrictEqual([
    'imp host host-a',
  ]);

  await expect(next.readHostInfo()).resolves.toStrictEqual({ live: 1, failed: [] });
});

test('it names an imp soon after it is made', async () => {
  const ctx = await setupTest();

  const names = createTailnetNames(ctx.namesDeps);

  const close = await names.open();

  ctx.stack.defer(close);

  const box = await seedProjectImp(ctx, { name: 'box' });

  await waitFor(() => {
    expect(names.readUrl(box)).toBe('https://box.tail1234.ts.net');
  });
});

test('it names an imp soon after its claim ends', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  await updateImpMove(ctx.db, box.id, 'sending');

  const names = createTailnetNames(ctx.namesDeps);

  await names.loops[0].run();

  const whileClaimed = ctx.tailscaleApi.services.count();

  const close = await names.open();

  ctx.stack.defer(close);

  await updateImpMove(ctx.db, box.id, null);

  await waitFor(() => {
    expect(names.readUrl(box)).toBe('https://box.tail1234.ts.net');
  });

  expect(whileClaimed).toBe(0);
});

test('it moves the name of an imp soon after the imp changes its project', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames(ctx.namesDeps);

  const close = await names.open();

  ctx.stack.defer(close);

  await waitFor(() => {
    expect(names.readUrl(box)).toBe('https://box.tail1234.ts.net');
  });

  await ctx.client.imps.update({ name: box.id, project: 'shop' });

  await waitFor(() => {
    expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual([
      'svc:box--shop',
    ]);
  });
});

test('it closes the socket of an imp that leaves its project and comes back, while a pass is held up', async () => {
  const ctx = await setupTest();
  const box = await seedProjectImp(ctx, { name: 'box' });

  const gate: { hold: Promise<null> | null } = { hold: null };
  const listing = Promise.withResolvers<null>();
  const listed = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      listServices: async () => {
        listing.resolve(null);

        await gate.hold;

        return ctx.namesDeps.api.listServices();
      },
    },
  });

  gate.hold = listed.promise;

  const close = await names.open();

  ctx.stack.defer(close);

  await listing.promise;

  const opened = ctx.namesDeps.sockets.readSocketPath(box.id);

  await ctx.client.imps.update({ name: box.id, project: 'shop' });
  await ctx.client.imps.update({ name: box.id, project: null });

  await waitFor(() => {
    expect(ctx.namesDeps.sockets.readSocketPath(box.id)).toBeNull();
  });

  gate.hold = null;

  listed.resolve(null);

  await waitFor(() => {
    expect(ctx.namesDeps.sockets.readSocketPath(box.id)).toBe(opened);
  });

  expect(opened).toBe(buildTailnetSocketPath(ctx.dataDir, box.id, 'svc:box'));
});

test('it runs one pass for the changes that come while a pass is held up', async () => {
  const ctx = await setupTest();

  const listing = Promise.withResolvers<null>();
  const listed = Promise.withResolvers<null>();

  const names = createTailnetNames({
    ...ctx.namesDeps,
    api: {
      ...ctx.namesDeps.api,
      listServices: async () => {
        listing.resolve(null);

        await listed.promise;

        return ctx.namesDeps.api.listServices();
      },
    },
  });

  const close = await names.open();

  await listing.promise;
  await seedProjectImp(ctx, { name: 'one' });
  await seedProjectImp(ctx, { name: 'two' });
  await seedProjectImp(ctx, { name: 'three' });

  listed.resolve(null);

  await waitFor(async () => {
    await expect(names.readHostInfo()).resolves.toStrictEqual({ live: 3, failed: [] });
  });

  await close();

  expect(
    ctx.tailscaleApi.requests.filter(
      (request) => request.method === 'GET' && request.path === '/tailnet/-/services',
    ),
  ).toHaveLength(2);
});

test('it changes nothing more once impd stops, and says nothing of what the stop cut', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'box' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    serve: {
      ...ctx.namesDeps.serve,
      writeServe: async (service, path) => {
        await ctx.namesDeps.serve.writeServe(service, path);

        ctx.stopping.abort();

        await ctx.namesDeps.sockets.stopSockets();
      },
    },
  });

  await seedProjectImp(ctx, { name: 'web' });

  await names.loops[0].run();

  const served = await ctx.namesDeps.serve.readServed();

  expect([...served.keys()]).toStrictEqual(['svc:box']);
  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual(['svc:box']);
  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([]);
});
