import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImpRef } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import { utils } from 'ssh2';
import invariant from 'tiny-invariant';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { createAuthorizedKeys, formatKeyFingerprint } from '../platform/ssh/authorized-keys';
import { createApiAudit } from '../services/access/audit/api-audit';
import { createRevocations } from '../services/access/auth/revocations';
import { buildStubSshBackend } from '../test-utils/imps/build-stub-ssh-backend';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { createImpdTables } from './create-impd-tables';
import folders from './generated-parts/folders.json' with { type: 'json' };

async function setupTest() {
  const database = await createTestDatabase();

  const counters = {
    withImp: () => {
      throw new Error('Unexpected turn.');
    },
    requireRunningImp: () => {
      throw new Error('Unexpected start.');
    },
    countTurnQueue: () => 0,
    tracker: { count: () => 0 },
  };

  return { ...database, counters };
}

test('it opens with the upgrade receipts beside the legacy tables', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL)');

  const core = await createImpdTables(ctx.db, ctx.counters, null);

  expect(core.earlyParts.map((part) => part.name).toSorted()).toStrictEqual(
    Object.keys(folders)
      .filter((name) => name !== 'ssh')
      .toSorted(),
  );
});

test('it registers HTTPS even when the domain is off', async () => {
  const ctx = await setupTest();
  const core = await createImpdTables(ctx.db, ctx.counters, null);

  expect(core.earlyParts.map((part) => part.name)).toContain('https');
});

test('it refuses a daemon restart with an unowned table', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const steps: string[] = [];

  const ctx = await startTestImpd(stack, {
    boundaries: {
      onStartupStep: (step) => {
        steps.push(step);
      },
    },
  });

  steps.length = 0;

  await ctx.db.schema
    .createTable('unclaimed_rows')
    .addColumn('id', 'text', (column) => column.primaryKey())
    .execute();

  await expect(ctx.restartImpd()).rejects.toThrow('No owner for unclaimed_rows');

  expect(steps).toStrictEqual(['build', 'check-list']);
});

test('it registers access as the owner of the token, SSH key and call audit tables', async () => {
  const ctx = await setupTest();
  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  expect(assembly.earlyParts.map((part) => part.name)).toContain('access');
});

test('it leaves SSH out of the parts assembled before guest and access services exist', async () => {
  const ctx = await setupTest();
  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  expect(assembly.earlyParts.map((part) => part.name)).not.toContain('ssh');
});

test('it opens SSH with its original settings after assembling another part list', async () => {
  const ctx = await setupTest();
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-start-ssh-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const sshDir = join(dataDir, 'ssh');
  const logs = captureImpdLogs();
  const port = claimFreePorts(1).take();
  const background = createTestBackground();
  const host = { background, clock: { now: Date.now } };
  const config = { dataDir, sshPort: port, sshAuthorizedKeys: true };

  const wiring = {
    audit: createApiAudit({
      background,
      db: ctx.db,
      now: host.clock.now,
      readErrorCode: () => 'INTERNAL_SERVER_ERROR',
    }),
    access: {
      authorizedKeys: createAuthorizedKeys(join(sshDir, 'authorized_keys')),
      tokens: { findSshKey: () => null },
      revocations: createRevocations(),
    },
    imps: {
      ...buildStubSshBackend().backend,
      readImpRecord: (reference: string) => {
        const ref = parseImpRef(reference);

        return ref === null ? Promise.resolve(undefined) : readImpByRef(ctx.db, ref);
      },
    },
    hostId: 'host-1',
  };

  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  const runtime = assembly.createRuntimeParts(config, host, wiring);
  const ssh = runtime.parts.find((part) => part.name === 'ssh');

  invariant(ssh?.open, 'Expected an SSH open hook in the completed part list');

  assembly.createRuntimeParts({ ...config, sshPort: null }, host, wiring);

  const close = await ssh.open();

  invariant(close, 'Expected an SSH listener on the original configured port');
  onTestFinished(close);

  const hostKey = utils.parseKey(readFileSync(join(sshDir, 'host_key'), 'utf8'));

  invariant(!(hostKey instanceof Error), 'Expected a readable SSH host key');

  expect({
    parts: runtime.parts.map((part) => part.name).toSorted(),
    logs,
  }).toStrictEqual({
    parts: Object.keys(folders).toSorted(),
    logs: [
      `INFO impd.ssh ssh on :${String(port)}, host key ${formatKeyFingerprint(hostKey.getPublicSSH())}`,
    ],
  });
});

test('it rejects an unowned table whose name resembles migration bookkeeping', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE kysely_migration_extra (id text PRIMARY KEY)');

  await expect(createImpdTables(ctx.db, ctx.counters, null)).rejects.toThrow(
    'No owner for kysely_migration_extra',
  );
});
