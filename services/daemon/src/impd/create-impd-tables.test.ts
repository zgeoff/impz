import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImpRef } from '@impz/api';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { createBeginner } from '../core/events/create-beginner';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { createAuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit } from '../services/access/audit/api-audit';
import { createRevocations } from '../services/access/auth/revocations';
import { loadTokenStore } from '../services/access/auth/token-store';
import { buildStubSignInAccess } from '../test-utils/identity/build-stub-sign-in-access';
import { buildStubCheckpointDeps } from '../test-utils/imps/build-stub-checkpoint-deps';
import { buildStubForkDeps } from '../test-utils/imps/build-stub-fork-deps';
import { buildStubHostUpkeep } from '../test-utils/imps/build-stub-host-upkeep';
import { buildStubImageBuildDeps } from '../test-utils/imps/build-stub-image-build-deps';
import { buildStubImageCalls } from '../test-utils/imps/build-stub-image-calls';
import { buildStubImpsAPIWiring } from '../test-utils/imps/build-stub-imps-api-wiring';
import { buildStubPolicyCalls } from '../test-utils/network/build-stub-policy-calls';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { buildStubSecretStore } from '../test-utils/secrets/build-stub-secret-store';
import { resolveTestGrants } from '../test-utils/secrets/resolve-test-grants';
import { openSshClient } from '../test-utils/surface/open-ssh-client';
import { createTestVmOperations } from '../test-utils/vm/create-test-vm-operations';
import { createImpdTables } from './create-impd-tables';
import { createMcpLink } from './create-mcp-link';
import folders from './generated-parts/folders.json' with { type: 'json' };
import { TABLE_OWNERS } from './generated-parts/part-columns';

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

  expect(core.earlyParts.map((part) => part.name).toSorted()).toStrictEqual<string[]>(
    Object.keys(folders)
      .filter(
        (name) =>
          !['ssh', 'access', 'events-and-operations', 'host-upkeep', 'imps-api'].includes(name),
      )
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

  await expect(ctx.restartImpd()).rejects.toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: unclaimed_rows\./v,
  );

  expect(steps).toStrictEqual(['build', 'check-list']);
});

test.each([
  { column: null, error: 'Unknown table: image_file_metadata' },
  { column: 'arch', error: 'Invalid columns: image_file_metadata' },
])('it refuses a daemon restart with invalid image metadata ($error)', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  const table = ctx.db.schema;

  await (row.column === null
    ? table.dropTable('image_file_metadata').execute()
    : table.alterTable('image_file_metadata').dropColumn(row.column).execute());

  await expect(ctx.restartImpd()).rejects.toThrow(row.error);
});

test('it registers access as the owner of the token, SSH key and call audit tables', async () => {
  const ctx = await setupTest();

  await createImpdTables(ctx.db, ctx.counters, null);

  expect(
    Object.entries(TABLE_OWNERS)
      .filter(([, owner]) => owner.feature === 'access')
      .map(([name]) => name)
      .toSorted(),
  ).toStrictEqual(['api_audit', 'token_ssh_keys', 'tokens']);
});

test.each([
  { table: 'saved_services', column: 'run' },
  { table: 'unsettled_addresses', column: 'may_have_sent' },
])('it refuses a restart when guest services lacks $table.$column', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.db.schema.alterTable(row.table).dropColumn(row.column).execute();

  await expect(ctx.restartImpd()).rejects.toThrow(`Invalid columns: ${row.table}`);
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
  const host = { background, clock: { now: Date.now, schedule: () => () => {} } };
  const config = { dataDir, dashboardDir: null, sshPort: port, sshAuthorizedKeys: true };
  const refuseOpen = mock(() => Promise.reject(new Error('Unexpected open.')));

  const wiring = {
    audit: createApiAudit({
      background,
      db: ctx.db,
      now: host.clock.now,
      readErrorCode: () => 'INTERNAL_SERVER_ERROR',
    }),
    access: {
      authorizedKeys: createAuthorizedKeys(join(sshDir, 'authorized_keys')),
      revocations: createRevocations(),
    },
    imps: {
      openGuest: refuseOpen,
      openDial: refuseOpen,
      openListener: refuseOpen,
      openAccept: refuseOpen,
      readImpRecord: (reference: string) => {
        const ref = parseImpRef(reference);

        return ref === null ? Promise.resolve(undefined) : readImpByRef(ctx.db, ref);
      },
    },
    hostId: 'host-1',
  };

  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  const tokenStore = await loadTokenStore({
    db: ctx.db,
    accessTables: assembly.access,
    rootToken: 'root-test-token',
    hostId: wiring.hostId,
    now: host.clock.now,
    onRemove: wiring.access.revocations.revoke,
    removeGrants: () => Promise.resolve(),
    isFileKey: wiring.access.authorizedKeys.probeListed,
  });

  const { creates, imps, ...sources } = buildStubImpsAPIWiring();

  const runtimeWiring = {
    ...wiring,
    ...sources,
    access: { ...wiring.access, ...buildStubSignInAccess(), tokens: tokenStore },
    governed: {
      beginner: createBeginner(host.clock.now),
      creates,
      operations: createTestVmOperations().createRunner([]),
      templateOperation: { definition: { kind: 'template.make' } },
      cleanUpOperation: { definition: { kind: 'host.clean-up' } },
      backupOperations: { interruptions: new Map() },
    },
    imps: {
      ...imps,
      ...wiring.imps,
      events: ctx.db.log,
      listImps: () => Promise.resolve([]),
      listImpRecords: () => Promise.resolve([]),
    },
    fitChecks: { images: () => Promise.resolve(null) },
    images: {},
    imageCalls: buildStubImageCalls(),
    checkpoints: buildStubCheckpointDeps(ctx.db),
    forks: buildStubForkDeps(),
    templates: {
      name: 'templates' as const,
      procedures: { templates: { create: refuseOpen } },
    },
    imageBuilds: buildStubImageBuildDeps(),
    backups: { service: null, begin: refuseOpen, runOperation: refuseOpen },
    buildUpkeepDeps: buildStubHostUpkeep,
    mcp: createMcpLink(createFakeClock(), null).deps,
  };

  const grants = await resolveTestGrants({ db: ctx.db });

  const rights = {
    secrets: { ...grants, ...buildStubSecretStore() },
    policy: buildStubPolicyCalls(),
    broker: { identity: null },
  };

  const runtime = assembly.createRuntimeParts(config, host, runtimeWiring, rights);
  const ssh = runtime.parts.find((part) => part.name === 'ssh');

  invariant(ssh?.open, 'Expected an SSH open hook in the completed part list');

  assembly.createRuntimeParts({ ...config, sshPort: null }, host, runtimeWiring, rights);

  const close = await ssh.open();

  invariant(close, 'Expected an SSH listener on the original configured port');
  onTestFinished(close);

  await expect(
    openSshClient({ host: '127.0.0.1', port, username: 'dev' }),
  ).rejects.toThrowWithMessage(Error, 'All configured authentication methods failed');

  expect({
    parts: runtime.parts.map((part) => part.name).toSorted(),
    logs,
  }).toStrictEqual({
    parts: Object.keys(folders).toSorted(),
    logs: [expect.stringContaining(`INFO impd.ssh ssh on :${String(port)}, host key SHA256:`)],
  });
});

test('it rejects an unowned table whose name resembles migration bookkeeping', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE kysely_migration_extra (id text PRIMARY KEY)');

  await expect(createImpdTables(ctx.db, ctx.counters, null)).rejects.toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: kysely_migration_extra\./v,
  );
});
