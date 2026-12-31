import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import { createImp, readImpByName } from '../../platform/db/list-imps';
import { createForwardedPeers } from '../../services/wake-proxy/forwarded-peers';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubTailscaleServe } from '../../test-utils/network/build-stub-tailscale-serve';
import { createStubTailscaleApi } from '../../test-utils/network/create-stub-tailscale-api';
import { startTestWakeProxy } from '../../test-utils/network/start-test-wake-proxy';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildTailnetSocketPath } from './build-tailnet-socket-path';
import { isSlotTarget } from './is-slot-target';
import { serveTailnetSockets } from './serve-tailnet-sockets';
import { createServiceServe } from './service-serve';
import { createServicesApi } from './services-api';
import { SERVICE_TAG, createTailnetNames } from './tailnet-names';
import type { TailnetNamesDeps } from './tailnet-names';
import { makePresenceCheck } from './wire-tailnet-names';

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
  });

  stack.defer(() => sockets.stopSockets());

  const namesDeps: Omit<TailnetNamesDeps, 'hostId'> = {
    config: { prefix: '', oauthFile: join(harness.dataDir, 'unused-oauth.json') },
    db: harness.db,
    api: createServicesApi({
      fetch,
      readCredential: () => ({ clientId: 'kExample', clientSecret: 'secret' }),
      now: createFakeClock().now,
    }),
    serve: createServiceServe(tailscale.runChecked),
    dataDir: harness.dataDir,
    sockets,
    isSlotTarget: (target) => isSlotTarget(target, harness.config),
    isImpPresent: makePresenceCheck(harness.imps, harness.db),

    readSuffix: () => Promise.resolve(null),
  };

  // assigned, not spread: a spread reads the harness's parts once
  return Object.assign(harness, {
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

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
  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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
  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it keeps a service as it was when tailscaled refuses its write', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  ctx.tailscale.failWritesAfter(0, 'tailscaled refused the write');

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

  expect(served).toStrictEqual(new Map());

  expect(names.readStatus().failed).toStrictEqual([
    { name: 'box', error: expect.stringContaining('tailscaled refused the write') },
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
  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const served = await createServiceServe(ctx.tailscale.runChecked).readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', [`http:80 ${target}`, `https:443 ${target}`]]]),
  );
});

test('it clears a service whose socket goes away while the service is written', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const real = createServiceServe(ctx.tailscale.runChecked);
  const gone = { value: false };

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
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

  await names.runSync();

  const served = await real.readServed();

  expect(served).toStrictEqual(new Map());

  expect(names.readStatus().failed).toStrictEqual([
    {
      name: 'box',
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
    hostId: 'host-a',
    sockets: { ...ctx.namesDeps.sockets, readSocketPath: () => null },
  });

  await names.runSync();

  expect(names.readStatus().failed).toStrictEqual([
    { name: 'box', error: 'impd does not serve the socket for svc:box yet' },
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(servedAtWrite).toHaveBeenCalledExactlyOnceWith([
    ['tailscale', 'serve', 'status', '--json'],
  ]);
});

test('it gives a live name its https URL on the tailnet', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const box = { id: created.id, project: created.project ?? null, name: created.name };

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  expect(names.readUrl(box)).toBe('https://box.tail1234.ts.net');
});

test('it gives no URL while the tailnet suffix is unknown', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const created = await createReadyImp(ctx.client, { name: 'box' });

  const box = { id: created.id, project: created.project ?? null, name: created.name };

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve(null),
  });

  await names.runSync();

  expect(names.readUrl(box)).toBeNull();
});

test('it counts each live name in its status', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(names.readStatus()).toStrictEqual({ live: 1, failed: [] });
});

test('it logs a name once when it goes live', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await names.runSync();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    'INFO impd.tailnet imp=box tailnet names: named svc:box',
  ]);
});

test('it only lists the services on a pass that finds everything in place', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const before = ctx.tailscaleApi.requests.length;
  const servedBefore = ctx.tailscale.calls.length;

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(names.readUrl(box)).toBeNull();

  expect(names.readStatus()).toStrictEqual({
    live: 0,
    failed: [
      { name: 'box', error: 'svc:box exists and this host does not own it' },
      { name: 'web', error: 'svc:web exists and this host does not own it' },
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(names.readStatus().failed).toStrictEqual([
    { name: 'box', error: 'svc:box exists and this host does not own it' },
  ]);

  expect(ctx.tailscaleApi.requests.map((request) => request.method)).not.toContain('PUT');
});

test('it clears a destroyed imp’s serve config, then deletes its service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await ctx.client.imps.remove({ name: 'box' });

  const lastServeAtDelete = mock<(argv: readonly string[] | undefined) => void>();

  network.use(
    http.delete('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () => {
      lastServeAtDelete(ctx.tailscale.calls.at(-1));
    }),
  );

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await ctx.client.imps.remove({ name: 'box' });
  await names.runSync();

  expect(names.readStatus()).toStrictEqual({ live: 0, failed: [] });
});

test('it logs the removal of a service no imp has', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await ctx.client.imps.remove({ name: 'box' });
  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  await updateImpMove(ctx.db, imp.id, 'sending');

  await names.runSync();

  expect(ctx.tailscaleApi.services.count()).toBe(1);
});

test('it neither writes nor clears a moving imp’s service while the move sends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const imp = await readImpByName(ctx.db, 'box');

  invariant(imp);

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  await updateImpMove(ctx.db, imp.id, 'sending');

  const requestsBefore = ctx.tailscaleApi.requests.length;
  const servedBefore = ctx.tailscale.calls.length;

  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  await updateImpMove(ctx.db, imp.id, 'sending');
  await updateImpMove(ctx.db, imp.id, 'moved');

  await names.runSync();

  expect(ctx.tailscaleApi.services.count()).toBe(0);
});

test('it never removes a service another host claimed for an imp it no longer has', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const first = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await first.runSync();
  await ctx.client.imps.remove({ name: 'box' });

  const second = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-b' });

  await second.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(names.readStatus()).toStrictEqual({
    live: 0,
    failed: [{ name: 'box', error: 'Tailscale GET /tailnet/-/services: 503 unavailable' }],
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await names.runSync();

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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const duringOutage = names.readStatus();

  await names.runSync();

  expect(duringOutage.live).toBe(0);
  expect(names.readStatus()).toStrictEqual({ live: 1, failed: [] });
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  const laptop = await readImpByName(ctx.db, 'laptop');

  expect(names.readStatus()).toStrictEqual({
    live: 1,
    failed: [
      {
        name: 'laptop',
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

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();

  expect(ctx.tailscale.calls.at(-1)).toStrictEqual(['tailscale', 'serve', 'clear', 'svc:gone']);
});

test('it logs a removal that fails, and goes on with the pass', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'box' });

  const names = createTailnetNames({ ...ctx.namesDeps, hostId: 'host-a' });

  await names.runSync();
  await ctx.client.imps.remove({ name: 'box' });

  network.use(
    http.delete('https://api.tailscale.com/api/v2/tailnet/-/services/:name', () =>
      HttpResponse.json({ message: 'forbidden' }, { status: 403 }),
    ),
  );

  await names.runSync();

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

  const service = await waitFor(async () => {
    const urls = await ctx.client.imps.url({ name: 'box' });

    invariant(urls.service !== null);

    return urls.service;
  });

  expect(service).toBe('https://box.tail1234.ts.net');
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
  expect(urls.service).toBeNull();
});

test('it names the service of an imp in a project by its host label', async () => {
  const ctx = await setupTest();
  const pr = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  expect(ctx.tailscaleApi.services.all().map((service) => service.name)).toStrictEqual([
    'svc:pr-142--shop',
  ]);

  expect(names.readUrl(pr)).toBe('https://pr-142--shop.tail1234.ts.net');
});

test('it gives no URL for a moved imp until its new name is published, then removes the old service', async () => {
  const ctx = await setupTest();
  const pr = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  const updated = await ctx.client.imps.update({ name: pr.id, project: 'blog' });

  const moved = { id: updated.id, project: updated.project ?? null, name: updated.name };

  // no pass has run since the move, so the last published name is the one the imp left
  const beforePass = names.readUrl(moved);

  await names.runSync();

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

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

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
    config: { ...ctx.namesDeps.config, prefix: 'imp-' },
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(long)).toBeNull();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    expect.stringContaining('is longer than the 63 characters a tailnet allows'),
  ]);
});

test('it gives no service to an imp whose host label a row that is moving in also holds', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('base');
  const plain = await seedProjectImp(ctx, { name: 'forge--yard' });

  const moving = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'incoming',
      imageName: image.name,
      imageArtifactId: image.id,
      moveState: 'receiving',
      slot: 3999,
      ip: '10.66.15.158',
    }),
  );

  // a row from before impd refused a shared label
  await runSql(ctx.db, "UPDATE imps SET name = 'forge', project = 'yard' WHERE id = ?", [
    moving.id,
  ]);

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(plain)).toBeNull();
  expect(names.readStatus().live).toBe(0);
});

test('it gives an imp whose service name would end in a hyphen no service, and logs why', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'forge-' });

  const names = createTailnetNames({
    ...ctx.namesDeps,
    hostId: 'host-a',
    readSuffix: () => Promise.resolve('tail1234.ts.net'),
  });

  await names.runSync();

  expect(ctx.tailscaleApi.services.all()).toStrictEqual([]);
  expect(names.readUrl(imp)).toBeNull();

  expect(ctx.logs.filter((line) => line.includes(' impd.tailnet '))).toStrictEqual([
    expect.stringContaining('ends in a hyphen'),
  ]);
});
