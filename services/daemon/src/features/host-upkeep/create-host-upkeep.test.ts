import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, rmSync, statSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SYSTEM_FEATURES, partFlagGaps } from '@impz/api';
import { createImpClient, waitForOperation } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { RPCHandler } from '@orpc/server/fetch';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import packageJson from '../../../package.json' with { type: 'json' };
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { removeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { seedOpenSignIn } from '../../test-utils/platform/seed-open-sign-in';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { buildRemovedAfterAccessPrincipal } from '../../test-utils/services/build-removed-after-access-principal';
import { listApiCalls } from '../../test-utils/services/list-api-calls';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';

async function setupTest(
  options: Pick<NonNullable<Parameters<typeof startTestImpd>[1]>, 'wrapDatabase'> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ramReads: number[] = [];
  const sweep = { before: (): Promise<void> => Promise.resolve() };

  const harness = await startTestImpd(stack, {
    ...options,
    frozenClockMs: Date.UTC(2026, 0, 2, 3, 4, 5),
    createStorage: (dataDir) => {
      const backend = createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      });

      return {
        ...backend,
        dropUnnamed: async (readLive, sweepOptions) => {
          await sweep.before();

          return backend.dropUnnamed(readLive, sweepOptions);
        },
      };
    },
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
    diskUsage: harness.diskUsage,
    sendToImpd,
    ramReads,
    setClock: harness.setClock,
    restartImpd: harness.restartImpd,
    createTestImage: harness.createTestImage,
    client: createImpClient({ url: 'http://impd.test', token: TEST_TOKEN, fetch: sendToImpd }),

    // a client whose calls come from `principal`, past the check of the credential it sends
    buildCaller: (principal: ReturnType<typeof buildMockPrincipal>) => {
      const handler = new RPCHandler(harness.impd.api.router);

      return createImpClient({
        url: 'http://impd.test',
        token: TEST_TOKEN,
        fetch: async (request) => {
          const result = await handler.handle(request, {
            prefix: '/rpc',
            context: { principal, ends: null },
          });

          invariant(result.matched);

          return result.response;
        },
      });
    },

    // writes the files of an imp that the host doesn't know
    writeLostImp: async () => {
      const lost = buildImpPaths(harness.dataDir, 'lost');

      await mkdir(lost.directory, { recursive: true });
      await writeFile(lost.disk, 'left behind');

      return lost;
    },

    // stops each clean-up of the files until the test lets it go on
    holdSweep: () => {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();

      onTestFinished(() => {
        released.resolve();
      });

      sweep.before = () => {
        reached.resolve();

        return released.promise;
      };

      return {
        reached: reached.promise,
        release: () => {
          released.resolve();
        },
      };
    },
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

  invariant(found.impID !== null);

  await ctx.client.imps.remove({ name: found.impID, waitSeconds: 25 });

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

test('it keeps the token of an open sign-in out of the copy', async () => {
  const ctx = await setupTest();

  const token = 'sign-in-token-for-a-copy-test';

  await seedOpenSignIn(ctx, token);

  const copy = await ctx.client.system.copyDatabase({ name: 'before-upgrade' });
  const bytes = await Bun.file(copy.path).arrayBuffer();

  expect(Buffer.from(bytes).includes(token)).toBeFalse();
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
    defined: true,
    message: 'database-copy before-upgrade already exists',
    data: { kind: 'database-copy', name: 'before-upgrade' },
  });
});

test('it refuses a copy that the disk has no room for, and leaves no file', async () => {
  const ctx = await setupTest();

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  await expect(ctx.client.system.copyDatabase({ name: 'before-upgrade' })).rejects.toMatchObject({
    code: 'DISK_FULL',
    defined: true,
    data: {
      availableBytes: 4 * 1024 ** 3,
      reserveBytes: 5 * 1024 ** 3,
      requestedBytes: expect.toBePositive(),
    },
  });

  expect(existsSync(join(ctx.dataDir, 'db-copies', 'before-upgrade.sqlite'))).toBeFalse();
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

test('it answers a clean-up with its operation before the work ends', async () => {
  const ctx = await setupTest();

  await ctx.writeLostImp();

  const held = ctx.holdSweep();

  const answer = await ctx.client.system.gc({ orphans: true });

  await held.reached;

  held.release();

  const ended = await waitForOperation(ctx.client, answer.operationID ?? '');

  expect({ answer, ended }).toStrictEqual({
    answer: { operationID: expect.any(String), state: 'running', result: null, error: null },
    ended: {
      id: answer.operationID ?? '',
      kind: 'host.clean-up',
      impID: null,
      parentID: null,
      principal: { iss: expect.toStartWith('host:'), sub: 'token:root' },
      retryKey: null,
      state: 'succeeded',
      currentStep: null,
      steps: [
        {
          name: 'clean',
          state: 'succeeded',
          startedAt: expect.toBeValidDate(),
          endedAt: expect.toBeValidDate(),
        },
      ],
      result: { dryRun: false, dropped: [{ kind: 'imp', id: 'lost' }], kept: [] },
      error: null,
      cancelRequested: false,
      revision: expect.toBeNumber(),
      createdAt: expect.toBeValidDate(),
      startedAt: expect.toBeValidDate(),
      endedAt: expect.toBeValidDate(),
    },
  });
});

test('it answers a clean-up with its report when the work ends within the wait', async () => {
  const ctx = await setupTest();
  const lost = await ctx.writeLostImp();
  const answer = await ctx.client.system.gc({ waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: {
      dryRun: false,
      dropped: [],
      kept: [
        {
          kind: 'imp',
          id: 'lost',
          location: lost.directory,
          bytes: expect.toBeNumber(),
          createdAt: expect.toBeValidDate(),
          snapshots: [],
        },
      ],
    },
    error: null,
  });
});

test('it finds the result of a clean-up that a restart cut', async () => {
  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'host.clean-up', name: 'clean', state: 'running' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });
  const lost = await ctx.writeLostImp();
  const cut = await ctx.client.system.gc({ orphans: true });

  await killer.stopped;

  const isThereAtTheCut = existsSync(lost.disk);

  await ctx.restartImpd();

  const ended = await waitForOperation(ctx.client, cut.operationID ?? '');

  expect({
    isThereAtTheCut,
    isLeft: existsSync(lost.disk),
    ended: [ended.kind, ended.state, ended.error, ended.result],
  }).toStrictEqual({
    isThereAtTheCut: true,
    isLeft: false,
    ended: [
      'host.clean-up',
      'succeeded',
      null,
      { dryRun: false, dropped: [{ kind: 'imp', id: 'lost' }], kept: [] },
    ],
  });
});

test('it stores no clean-up for a caller whose right has gone', async () => {
  const ctx = await setupTest();
  const lost = await ctx.writeLostImp();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const storage = await openStandaloneAccessTables(ctx.db);

  // the token goes after the check at the start of the call, before the work is stored
  const caller = ctx.buildCaller(
    buildRemovedAfterAccessPrincipal(
      buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] }),
      () => removeTokenRecord(storage, token.id),
      { afterReads: 1 },
    ),
  );

  await expect(caller.system.gc({ orphans: true })).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });

  const stored = await readOperationsOfKind(ctx.db, 'host.clean-up');

  expect({ stored, isLeft: existsSync(lost.disk) }).toStrictEqual({ stored: [], isLeft: true });
});

test('it runs one clean-up at a time, and ends one that is cancelled while it waits', async () => {
  const ctx = await setupTest();
  const lost = await ctx.writeLostImp();

  const held = ctx.holdSweep();

  const first = await ctx.client.system.gc({});

  await held.reached;

  const second = await ctx.client.system.gc({ orphans: true });

  await ctx.client.operations.cancel({ id: second.operationID ?? '' });

  held.release();

  const ended = await waitForOperation(ctx.client, first.operationID ?? '');

  await expect(waitForOperation(ctx.client, second.operationID ?? '')).rejects.toMatchObject({
    code: 'CANCELLED',
  });

  expect([ended.state, existsSync(lost.disk)]).toStrictEqual(['succeeded', true]);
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
