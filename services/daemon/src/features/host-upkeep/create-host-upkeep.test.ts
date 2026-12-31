import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SYSTEM_FEATURES, partFlagGaps } from '@impz/api';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import packageJson from '../../../package.json' with { type: 'json' };
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { seedOperation } from '../../test-utils/platform/seed-operation';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ramReads: number[] = [];

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 2, 3, 4, 5),
    boundaries: {
      host: {
        readVmRam: (handle) => {
          const pid = harness.fake.findPid(handle.vmId);

          invariant(pid !== null);

          ramReads.push(pid);

          const ram = harness.fake.alive.has(pid) ? { ramMib: 300, hugetlbMib: 0 } : null;

          return Promise.resolve(ram);
        },
      },
    },
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  return {
    db: harness.db,
    dataDir: harness.dataDir,
    sendToImpd,
    ramReads,
    setClock: harness.setClock,
    restartImpd: harness.restartImpd,
    createTestImage: harness.createTestImage,
    client: createImpClient({ url: 'http://impd.test', token: TEST_TOKEN, fetch: sendToImpd }),
  };
}

test('it answers the features with the impd version, and every feature on but the two this host has no setting for', async () => {
  const ctx = await setupTest();
  const answer = await ctx.client.system.features();

  expect(answer).toStrictEqual({
    version: packageJson.version,
    features: {
      ...SYSTEM_FEATURES,
      ...Object.fromEntries(Object.keys(partFlagGaps).map((name) => [name, true])),
      backups: false,
      secretIdentity: false,
    },
  });
});

test('it reports grant scopes, which an older impd drops unread', async () => {
  const ctx = await setupTest();
  const answer = await ctx.client.system.features();

  expect(answer.features.grantScopes).toBe(true);
});

test('it reports trust grants, which an older impd refuses unread', async () => {
  const ctx = await setupTest();
  const answer = await ctx.client.system.features();

  expect(answer.features.trustGrants).toBe(true);
});

test('it answers no identity in the system info while impd has no issuer', async () => {
  const ctx = await setupTest();
  const info = await ctx.client.system.info();

  expect(info).not.toHaveProperty('identity');
});

test('it answers the system info with the architecture of the guests the host boots', async () => {
  const ctx = await setupTest();
  const info = await ctx.client.system.info();

  expect(info.guestArch).toBe(readHostGuestArch());
});

test('it answers the system info with no bad artifact while every disk file is there', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('pv-base');

  const info = await ctx.client.system.info();

  expect(info.artifacts).toStrictEqual({ bad: [], badCount: 0 });
});

test('it lists an image whose disk file is gone in the system info', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('pv-base');

  rmSync(join(ctx.dataDir, 'images', 'pv-base', 'rootfs.ext4'));

  const info = await ctx.client.system.info();

  expect(info.artifacts).toStrictEqual({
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

test('it keeps /health answering while an artifact has no disk file', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('pv-base');

  rmSync(join(ctx.dataDir, 'images', 'pv-base', 'rootfs.ext4'));

  const health = await ctx.sendToImpd(new Request('http://impd.test/health'));

  expect(health.status).toBe(200);
});

test('it warns of parked work, and the warning goes when the imp is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  const id = await seedOperation(ctx.db, {
    kind: 'shelf.build',
    params: {},
    targetId: imp.id,
    state: 'queued',
    nowMs: Date.UTC(2026, 0, 2),
  });

  await ctx.restartImpd();

  // what an agent does with the warning: read the operation that it names, and remove its imp
  const warned = await ctx.client.system.info();

  const [named] = (warned.warnings ?? []).flatMap((warning) => warning.operations ?? []);

  invariant(named !== undefined);

  const found = await ctx.client.operations.get({ id: named });

  invariant(found.impId !== null);

  await ctx.client.imps.remove({ name: found.impId });

  const cleared = await ctx.client.system.info();

  expect({
    warned: warned.warnings,
    found: { id: found.id, state: found.state },
    cleared: cleared.warnings,
  }).toStrictEqual({
    warned: [
      {
        code: 'WORK_PARKED',
        message:
          'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
        operations: [id],
      },
    ],
    found: { id, state: 'parked' },
    cleared: [],
  });
});

test('it names the parked work to a token that may only read the host', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'watcher', scope: 'read' });

  const id = await seedOperation(ctx.db, {
    kind: 'shelf.build',
    params: {},
    targetId: null,
    state: 'queued',
    nowMs: Date.UTC(2026, 0, 2),
  });

  await ctx.restartImpd();

  const reader = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const info = await reader.system.info();

  expect(info.warnings).toStrictEqual([
    {
      code: 'WORK_PARKED',
      message:
        'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
      operations: [id],
    },
  ]);
});

test('it names no operation to a token that reaches only some imps', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'manage', imps: ['fern'] });

  await seedOperation(ctx.db, {
    kind: 'shelf.build',
    params: {},
    targetId: null,
    state: 'queued',
    nowMs: Date.UTC(2026, 0, 2),
  });

  await ctx.restartImpd();

  const agent = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const info = await agent.system.info();

  expect(info.warnings).toStrictEqual([
    {
      code: 'WORK_PARKED',
      message:
        'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
    },
  ]);
});

test('it puts no name of an imp into the health answer', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  await seedOperation(ctx.db, {
    kind: 'shelf.build',
    params: {},
    targetId: imp.id,
    state: 'queued',
    nowMs: Date.UTC(2026, 0, 2),
  });

  rmSync(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'));

  await ctx.restartImpd();

  const response = await ctx.sendToImpd(new Request('http://impd.test/health'));
  const health: unknown = await response.json();

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [
      'FILES_MISSING: the files of 1 image are missing; `impz info` shows which to make again or remove',
      'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
    ],
  });
});

test('it refuses the key set while impd has no issuer', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.identity.jwks()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it refuses a key change while impd has no issuer', async () => {
  const ctx = await setupTest();

  const staging = ctx.client.identity.stageKey({ at: new Date(Date.UTC(2027, 0, 1)) });

  await expect(staging).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it answers the features without measuring an awake imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.ramReads.length = 0;

  await ctx.client.system.features();

  expect(ctx.ramReads).toStrictEqual([]);
});

test('it answers the features to a read-only token', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'watcher', scope: 'read' });

  const reader = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const answer = await reader.system.features();

  expect(answer.features).toStrictEqual({
    ...SYSTEM_FEATURES,
    ...Object.fromEntries(Object.keys(partFlagGaps).map((name) => [name, true])),
    backups: false,
    secretIdentity: false,
  });
});

test('it answers a copy with its fields in the order a restore script reads them', async () => {
  const ctx = await setupTest();
  const copy = await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  expect(Object.keys(copy)).toStrictEqual([
    'path',
    'sizeBytes',
    'lastMigration',
    'impVersion',
    'createdAt',
    'integrity',
  ]);
});

test('it answers a copy with its path, size, schema version, impd version and time', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 4, 6, 7, 8, 9));

  const copy = await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  const path = join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite');
  const lastMigration = Object.keys(REGISTERED_MIGRATIONS).toSorted().at(-1);

  invariant(lastMigration !== undefined);

  expect(copy).toStrictEqual({
    path,
    sizeBytes: statSync(path).size,
    lastMigration,
    impVersion: packageJson.version,
    createdAt: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
    integrity: 'ok',
  });
});

test('it writes the copy owner-only in an owner-only directory', async () => {
  const ctx = await setupTest();

  await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  expect(statSync(join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite')).mode & 0o777).toBe(
    0o600,
  );

  expect(statSync(join(ctx.dataDir, 'db-copies')).mode & 0o777).toBe(0o700);
});

test('it copies the rows the database holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  const opened = new Database(join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite'), {
    readonly: true,
  });

  onTestFinished(() => {
    opened.close();
  });

  expect(opened.query('SELECT name FROM imps').all()).toStrictEqual([{ name: 'dev' }]);
});

test('it records the copy in the API audit log', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 4, 6, 7, 8, 9));

  await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  const audit = await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 100, null);

    const copies = calls.filter((call) => call.procedure === 'system.copyDatabase');

    expect(copies).toHaveLength(1);

    return copies;
  });

  expect(audit).toStrictEqual([
    {
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      procedure: 'system.copyDatabase',
      actor: 'token',
      actorName: 'root',
      outcome: 'ok',
      durationMs: 0,
    },
  ]);
});

test('it names a copy without a name for the time it was taken', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 4, 6, 7, 8, 9));

  const copy = await ctx.client.system.copyDatabase({});

  expect(copy.path).toBe(join(ctx.dataDir, 'db-copies', 'imp-20260506-070809.sqlite'));
});

test('it refuses a name a copy already has with a conflict', async () => {
  const ctx = await setupTest();

  await ctx.client.system.copyDatabase({ name: 'before-upgrade' });

  await expect(ctx.client.system.copyDatabase({ name: 'before-upgrade' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test.each([['../../etc/x'], ['/tmp/x']])('it refuses %s as a copy name', async (name) => {
  const ctx = await setupTest();

  await expect(ctx.client.system.copyDatabase({ name })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses a copy to a manage token limited to some imps', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'scoped', scope: 'manage', imps: ['dev*'] });

  const scoped = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(scoped.system.copyDatabase({ name: 'scoped' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it lets a host-wide manage token copy', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'host-wide', scope: 'manage' });

  const hostWide = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const copy = await hostWide.system.copyDatabase({ name: 'host-wide' });

  expect(copy.path).toBe(join(ctx.dataDir, 'db-copies', 'host-wide.sqlite'));
});

test('it gives the client the other host sections when the kernel read fails', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = { broken: false };

  const harness = await startTestImpd(stack, {
    boundaries: {
      host: {
        readKernel: () => {
          if (host.broken) {
            throw new Error('no kernel data');
          }

          return '6.12.0';
        },
      },
    },
  });

  const healthy = await harness.client.system.info();

  host.broken = true;

  const partial = await harness.client.system.info();

  const { host: section, ...other } = healthy;

  expect({
    kernel: section?.kernel,
    partial,
    complete: Object.hasOwn(healthy, 'missing'),
  }).toStrictEqual({ kernel: '6.12.0', partial: { ...other, missing: ['host'] }, complete: false });
});
