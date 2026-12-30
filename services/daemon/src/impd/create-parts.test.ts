import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import type { StopPart } from '../core/life/stop/types';
import { CORE_MIGRATIONS } from '../platform/db/run-migrations';
import { dropEmptyLegacyTable } from '../test-utils/platform/drop-empty-legacy-table';
import { runSql } from '../test-utils/platform/run-sql';
import { openSshClient } from '../test-utils/surface/open-ssh-client';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startStubInnerAgent } from '../test-utils/vm/start-stub-inner-agent';
import { openHostDatabase } from './open-host-database';

async function setupTest(
  stopParts: readonly StopPart[] = [],
  env: Readonly<Record<string, string>> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    guest: {},
    env,
    boundaries: { parts: 'none', stopParts },
    openDatabase: async (now) => {
      const db = await openHostDatabase(new Database(), now, 'none');

      try {
        await dropEmptyLegacyTable(db, 'imp_leases');

        return db;
      } catch (error) {
        await db.destroy();

        throw error;
      }
    },
  });

  await ctx.createTestImage('base');

  return ctx;
}

test('it starts with an empty list and creates, sleeps and wakes an imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'orchard' });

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

  expect({ parts: ctx.impd.parts, sleeping, awake }).toMatchObject({
    parts: [],
    sleeping: { id: imp.id, state: 'sleeping' },
    awake: { id: imp.id, state: 'running' },
  });
});

test('it sends no guest probes with an empty part list', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'pear' });

  const agent = await startStubInnerAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: true, restarts: 1 },
  });

  await ctx.impd.idle.runCheck();

  expect(agent.received).toBeEmpty();
});

test('it leaves the configured SSH port closed with an empty part list', async () => {
  const port = claimFreePorts(1).take();

  await setupTest([], { IMP_SSH_PORT: String(port) });

  const opening = openSshClient({ host: '127.0.0.1', port, username: 'dev' });

  await expect(opening).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

test('it ignores imp fields supplied by a stop-only part in an empty build', async () => {
  const part = {
    name: 'orchard',
    impFields: { present: () => ({ name: 'pear' }) },
  };

  const ctx = await setupTest([part]);
  const imp = await createReadyImp(ctx.client, { name: 'orchard' });
  const views = await ctx.client.imps.list();

  expect(
    views.map((view) => ({ id: view.id, name: view.name, missing: view.missing })),
  ).toStrictEqual([{ id: imp.id, name: 'orchard', missing: undefined }]);
});
