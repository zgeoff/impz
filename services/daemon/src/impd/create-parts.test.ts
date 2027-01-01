import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { UnknownProcedureError } from '@impz/client';
import { readOperation, waitForChange } from '@impz/durable';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { readArtifact } from '../core/files/artifacts/read-artifact';
import { readTaggedArtifact } from '../core/files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../core/files/build-sleep-tag';
import type { StopPart } from '../core/life/stop/types';
import { CORE_MIGRATIONS } from '../platform/db/run-migrations';
import { openSshClient } from '../test-utils/features/open-ssh-client';
import { dropEmptyLegacyTable } from '../test-utils/platform/drop-empty-legacy-table';
import { runSql } from '../test-utils/platform/run-sql';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { buildImpPaths } from '../vm/storage/build-imp-paths';
import { openHostDatabase } from './open-host-database';

async function setupTest(
  stopParts: readonly StopPart[] = [],
  env: Readonly<Record<string, string>> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const requests: string[] = [];

  const ctx = await startTestImpd(stack, {
    guest: {},
    env,
    boundaries: { parts: 'none', stopParts },
    onGuestRequest: (request) => {
      if (request.op === 'services.list') {
        requests.push(request.op);
      }
    },
    openDatabase: async (now) => {
      const db = await openHostDatabase(new Database(), now, 'none');

      try {
        await dropEmptyLegacyTable(db, 'imp_leases');
        await dropEmptyLegacyTable(db, 'trusted_issuers');
        await dropEmptyLegacyTable(db, 'peer_nonces');

        return db;
      } catch (error) {
        await db.destroy();

        throw error;
      }
    },
  });

  await ctx.createTestImage('base');

  // the core serves no operations.wait, so this follows the create in its journal
  const createReadyImp = async (name: string) => {
    const started = await ctx.client.imps.create({ name });

    const ended = await waitForChange(ctx.db.log.changes, {
      read: () => readOperation(ctx.db, started.operationID ?? ''),
      isChanged: (operation) => operation !== null && operation.endedAt !== null,
      signal: AbortSignal.timeout(5000),
    });

    invariant(ended?.state === 'succeeded' && ended.targetId !== null, 'The create did not end');

    return ctx.client.imps.get({ name: ended.targetId });
  };

  return Object.assign(ctx, { requests, createReadyImp });
}

test('it starts with an empty list and creates, sleeps and wakes an imp', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createReadyImp('orchard');

  await ctx.client.imps.sleep({ name: imp.name });

  const sleeping = await ctx.client.imps.get({ name: imp.name });

  await ctx.client.imps.wake({ name: imp.name });

  const awake = await ctx.client.imps.get({ name: imp.name });
  const history = await runSql(ctx.db, 'SELECT name FROM kysely_migration ORDER BY name');

  expect(history).toStrictEqual(
    Object.keys(CORE_MIGRATIONS)
      .toSorted()
      .map((name) => ({ name })),
  );

  const sessionTables = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('saved_sessions', 'session_log_folders')",
  );

  expect(sessionTables).toStrictEqual([]);

  const guestTables = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE name IN ('saved_services', 'unsettled_addresses')",
  );

  const guestMigrations = await runSql(
    ctx.db,
    "SELECT name FROM kysely_migration WHERE name = '089_add_guest_services'",
  );

  expect({ requests: ctx.requests, guestTables, guestMigrations }).toStrictEqual({
    requests: [],
    guestTables: [],
    guestMigrations: [],
  });

  expect({ parts: ctx.impd.parts, sleeping, awake }).toMatchObject({
    parts: [],
    sleeping: { id: imp.id, state: 'sleeping' },
    awake: { id: imp.id, state: 'running' },
  });
});

test('it puts the table of its firewall in force with an empty part list', async () => {
  const ctx = await setupTest();

  ctx.nftScripts.length = 0;

  await ctx.restartImpd();

  expect(ctx.nftScripts).toStrictEqual([expect.stringMatching(/^table /v)]);
});

test('it creates, sleeps, wakes, stops, starts, restores and removes an imp with an empty part list', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createReadyImp('orchard');

  const disk = buildImpPaths(ctx.dataDir, imp.id).disk;

  await ctx.client.imps.sleep({ name: imp.name });

  const asleep = await ctx.client.imps.get({ name: imp.name });

  await ctx.client.imps.wake({ name: imp.name });

  const awake = await ctx.client.imps.get({ name: imp.name });

  await ctx.client.imps.stop({ name: imp.name });

  const stopped = await ctx.client.imps.get({ name: imp.name });

  writeFileSync(disk, 'saved');

  await ctx.client.imps.start({ name: imp.name });

  const started = await ctx.client.imps.get({ name: imp.name });

  // no feature serves a checkpoint here, so the test asks the core for the copy and the restore
  const ask = { id: imp.id, by: 'impd' } as const;

  await ctx.imps.withImp(ask, async (held) => {
    await ctx.impd.copyWork.captureDisk(held, {
      id: 'orchard-disk',
      kind: 'template',
      holds: [{ holder: 'garden', label: null }],
      principal: 'impd',
    });

    writeFileSync(disk, 'changed');

    const copy = await readArtifact(ctx.db, 'orchard-disk');

    invariant(copy, 'the core kept no copy of the disk');

    await ctx.imps.startRestore(held, copy, ask);
  });

  const restored = await ctx.client.imps.get({ name: imp.name });
  const restoredDisk = await Bun.file(disk).text();

  await ctx.client.imps.remove({ name: imp.name });

  const left = await ctx.client.imps.list();

  expect({
    parts: ctx.impd.parts,
    states: [asleep, awake, stopped, started, restored].map((view) => view.state),
    restoredDisk,
    left,
    liveVMs: ctx.fake.alive.size,
    isDiskLeft: existsSync(disk),
  }).toStrictEqual({
    parts: [],
    states: ['sleeping', 'running', 'stopped', 'running', 'running'],
    restoredDisk: 'saved',
    left: [],
    liveVMs: 0,
    isDiskLeft: false,
  });
});

test('it sends no guest probes with an empty part list', async () => {
  const ctx = await setupTest();
  const imp = await ctx.createReadyImp('pear');

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: true, restarts: 1 },
  });

  await ctx.impd.idle.runCheck();

  expect(agent.received).toBeEmpty();
});

test('it records contributed snapshot metadata without accepting lifecycle fields', async () => {
  const part = {
    name: 'orchard',
    readSnapshotMetadata: () =>
      Promise.resolve({ orchard: { count: 1 }, pluggedMib: 1, memoryMib: 1 }),
  } satisfies StopPart;

  const ctx = await setupTest([part]);
  const imp = await ctx.createReadyImp('pear');

  await ctx.client.imps.sleep({ name: imp.name });

  const snapshot = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

  expect(snapshot?.meta).toMatchObject({
    orchard: { count: 1 },
    memoryMib: imp.memoryMib,
  });

  expect(snapshot?.meta).not.toHaveProperty('pluggedMib');
});

test('it refuses duplicate fields from registered snapshot readers', async () => {
  const ctx = await setupTest([
    { name: 'orchard', readSnapshotMetadata: () => Promise.resolve({ count: 1 }) },
    { name: 'garden', readSnapshotMetadata: () => Promise.resolve({ count: 2 }) },
  ]);

  const imp = await ctx.createReadyImp('pear');

  await expect(ctx.client.imps.sleep({ name: imp.name })).rejects.toThrow();

  const snapshot = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

  expect(snapshot).toBeUndefined();
});

test('it serves Access procedures with an empty lifecycle part list', async () => {
  const ctx = await setupTest();
  const identity = await ctx.client.tokens.whoami();
  const calls = await ctx.client.audit.calls({});

  expect({ name: identity.name, calls, parts: ctx.impd.parts }).toStrictEqual({
    name: 'root',
    calls: [],
    parts: [],
  });
});

test('it leaves the configured SSH port closed with an empty part list', async () => {
  const port = claimFreePorts(1).take();

  await setupTest([], { IMP_SSH_PORT: String(port) });

  const opening = openSshClient({ host: '127.0.0.1', port, username: 'dev' });

  await expect(opening).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

test('it serves no event or operation procedure with an empty part list', async () => {
  const ctx = await setupTest();

  const replies = await Promise.allSettled([
    ctx.client.events.snapshot(),
    ctx.client.events.stream({ after: 0, logID: 'log-a' }),
    ctx.client.events.list({ after: 0, logID: 'log-a' }),
    ctx.client.operations.get({ id: 'missing' }),
    ctx.client.operations.list(),
    ctx.client.operations.wait({ id: 'missing' }),
    ctx.client.operations.cancel({ id: 'missing' }),
  ]);

  expect(replies).toStrictEqual([
    { status: 'rejected', reason: new UnknownProcedureError('events.snapshot') },
    { status: 'rejected', reason: new UnknownProcedureError('events.stream') },
    { status: 'rejected', reason: new UnknownProcedureError('events.list') },
    { status: 'rejected', reason: new UnknownProcedureError('operations.get') },
    { status: 'rejected', reason: new UnknownProcedureError('operations.list') },
    { status: 'rejected', reason: new UnknownProcedureError('operations.wait') },
    { status: 'rejected', reason: new UnknownProcedureError('operations.cancel') },
  ]);
});

test('it serves no host upkeep procedure with an empty part list', async () => {
  const ctx = await setupTest();

  const replies = await Promise.allSettled([
    ctx.client.system.info(),
    ctx.client.system.features(),
    ctx.client.system.gc({}),
  ]);

  expect(replies).toStrictEqual([
    { status: 'rejected', reason: new UnknownProcedureError('system.info') },
    { status: 'rejected', reason: new UnknownProcedureError('system.features') },
    { status: 'rejected', reason: new UnknownProcedureError('system.gc') },
  ]);
});

test('it ignores imp fields supplied by a stop-only part in an empty build', async () => {
  const part = {
    name: 'orchard',
    impFields: { present: () => ({ name: 'pear' }) },
  };

  const ctx = await setupTest([part]);
  const imp = await ctx.createReadyImp('orchard');
  const views = await ctx.client.imps.list();

  expect(
    views.map((view) => ({ id: view.id, name: view.name, missing: view.missing })),
  ).toStrictEqual([{ id: imp.id, name: 'orchard', missing: undefined }]);
});
