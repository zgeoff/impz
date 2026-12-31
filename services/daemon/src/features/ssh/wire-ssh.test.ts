import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImpRef } from '@impz/api';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import { Client } from 'ssh2';
import invariant from 'tiny-invariant';
import { createImpdTables } from '../../impd/create-impd-tables';
import { createMcpLink } from '../../impd/create-mcp-link';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { createAuthorizedKeys } from '../../platform/ssh/authorized-keys';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { createApiAudit } from '../../services/access/audit/api-audit';
import { createRevocations } from '../../services/access/auth/revocations';
import { loadTokenStore } from '../../services/access/auth/token-store';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { buildStubSignInAccess } from '../../test-utils/identity/build-stub-sign-in-access';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubCheckpointDeps } from '../../test-utils/imps/build-stub-checkpoint-deps';
import { buildStubForkDeps } from '../../test-utils/imps/build-stub-fork-deps';
import { buildStubHostUpkeep } from '../../test-utils/imps/build-stub-host-upkeep';
import { buildStubImageBuildDeps } from '../../test-utils/imps/build-stub-image-build-deps';
import { buildStubImageCalls } from '../../test-utils/imps/build-stub-image-calls';
import { buildStubSshBackend } from '../../test-utils/imps/build-stub-ssh-backend';
import { buildStubPolicyCalls } from '../../test-utils/network/build-stub-policy-calls';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestBackground } from '../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildStubSecretStore } from '../../test-utils/secrets/build-stub-secret-store';
import { resolveTestGrants } from '../../test-utils/secrets/resolve-test-grants';
import { openSshChannel } from '../../test-utils/surface/open-ssh-channel';
import { openSshClient } from '../../test-utils/surface/open-ssh-client';
import { createTestVmOperations } from '../../test-utils/vm/create-test-vm-operations';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-start-ssh-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const sshDir = join(dataDir, 'ssh');

  const database = await createTestDatabase();

  const assembly = await createImpdTables(
    database.db,
    {
      withImp: () => Promise.reject(new Error('Unexpected turn.')),
      requireRunningImp: () => Promise.reject(new Error('Unexpected start.')),
      countTurnQueue: () => 0,
      tracker: { count: () => 0 },
    },
    null,
  );

  const logs = captureImpdLogs();
  const ssh = buildStubSshBackend();
  const background = createTestBackground();

  mkdirSync(sshDir, { mode: 0o700 });

  const wiring = {
    audit: createApiAudit({
      background,
      db: database.db,
      now: Date.now,
      readErrorCode: () => 'INTERNAL_SERVER_ERROR',
    }),
    access: {
      authorizedKeys: createAuthorizedKeys(join(sshDir, 'authorized_keys')),
      revocations: createRevocations(),
    },
    imps: {
      ...ssh.backend,
      readImpRecord: (reference: string) => {
        const ref = parseImpRef(reference);

        return ref === null ? Promise.resolve(undefined) : readImpByRef(database.db, ref);
      },
    },
    hostId: 'host-1',
  };

  const port = claimFreePorts(1).take();

  const defaultSettings = {
    sshPort: port,
    sshAuthorizedKeys: true,
  };

  const host = { background, clock: { now: Date.now, schedule: () => () => {} } };

  const tokenStore = await loadTokenStore({
    db: database.db,
    accessTables: assembly.access,
    rootToken: 'root-test-token',
    hostId: wiring.hostId,
    now: host.clock.now,
    onRemove: wiring.access.revocations.revoke,
    removeGrants: () => Promise.resolve(),
    isFileKey: wiring.access.authorizedKeys.probeListed,
  });

  const runtimeWiring = {
    ...wiring,
    access: { ...wiring.access, ...buildStubSignInAccess(), tokens: tokenStore },
    governed: {
      operations: createTestVmOperations().createRunner([]),
      templateOperation: { definition: { kind: 'template.make' } },
    },
    imps: {
      ...wiring.imps,
      events: database.db.log,
      listImps: () => Promise.resolve([]),
      listImpRecords: () => Promise.resolve([]),
      toApi: () => Promise.reject(new Error('Unexpected event.')),
      readRecordApi: () => {
        throw new Error('Unexpected event.');
      },
    },
    fitChecks: { images: () => Promise.resolve(null) },
    images: {},
    imageCalls: buildStubImageCalls(),
    checkpoints: buildStubCheckpointDeps(database.db),
    forks: buildStubForkDeps(),
    imageBuilds: buildStubImageBuildDeps(),
    backups: null,
    buildUpkeepDeps: buildStubHostUpkeep,
    mcp: createMcpLink(createFakeClock(), null).deps,
  };

  const grants = await resolveTestGrants({ db: database.db });

  const secrets = { ...grants, ...buildStubSecretStore() };

  const createFeature = (
    settings: { sshPort: number | null; sshAuthorizedKeys: boolean } = defaultSettings,
  ) => {
    const runtime = assembly.createRuntimeParts(
      { ...settings, dataDir, dashboardDir: null },
      host,
      runtimeWiring,
      { secrets, policy: buildStubPolicyCalls() },
    );

    const sshPart = runtime.parts.find((part) => part.name === 'ssh');

    invariant(sshPart?.open);

    return { open: sshPart.open };
  };

  return { sshDir, db: database.db, logs, ssh, port, createFeature };
}

test('it starts no gateway when IMP_SSH_PORT turns it off', async () => {
  const ctx = await setupTest();
  const close = await ctx.createFeature({ sshPort: null, sshAuthorizedKeys: true }).open();

  expect(close).toBeUndefined();
  expect(ctx.logs).toStrictEqual([]);
});

test('it logs a corrupt host key and leaves the gateway off', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.sshDir, 'host_key'), 'garbage');

  const close = await ctx.createFeature().open();

  expect(close).toBeUndefined();

  expect(ctx.logs).toStrictEqual([
    expect.toSatisfy((line: string) => /^WARNING impd\.ssh not started on :\d+: \S/v.test(line)),
  ]);
});

test('it logs an unreadable host key and leaves the gateway off', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.sshDir, 'host_key'));

  const close = await ctx.createFeature().open();

  expect(close).toBeUndefined();

  expect(ctx.logs).toStrictEqual([
    expect.toSatisfy((line: string) => /^WARNING impd\.ssh not started on :\d+: \S/v.test(line)),
  ]);
});

test('it logs a key from authorized_keys in to an imp in the database', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  writeFileSync(join(ctx.sshDir, 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const close = await ctx.createFeature().open();

  invariant(close);
  onTestFinished(close);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.port,
    username: 'dev',
    privateKey: key.private,
  });

  const client = await login;

  expect(client).toBeInstanceOf(Client);
});

test('it audits a command an ssh login opens as the key that logged in', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const created = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  ctx.ssh.putImp(buildMockImpRecord({ id: created.id, name: 'dev' }));

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  writeFileSync(join(ctx.sshDir, 'authorized_keys'), `${key.public} me@laptop\n`, {
    mode: 0o600,
  });

  const close = await ctx.createFeature().open();

  invariant(close);
  onTestFinished(close);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.port,
    username: 'dev',
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  const calls = await waitFor(async () => {
    const listed = await listApiCalls(
      ctx.db,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

    expect(listed).toHaveLength(1);

    return listed;
  });

  expect(calls).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      procedure: 'ssh',
      actor: 'ssh',
      actorName: 'key me@laptop',
      imp: 'dev',
      outcome: 'ok',
      durationMs: expect.toBeNumber(),
    },
  ]);
});

test('it refuses a key from authorized_keys when IMP_SSH_AUTHORIZED_KEYS is false', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  writeFileSync(join(ctx.sshDir, 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const close = await ctx.createFeature({ sshPort: ctx.port, sshAuthorizedKeys: false }).open();

  invariant(close);
  onTestFinished(close);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.port,
    username: 'dev',
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it runs a command for an ssh login named by an imp’s project and name', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  const seeded = await seedProjectImp({ db: ctx.db }, { name: 'pr-142', project: 'shop' });

  ctx.ssh.putImp(buildMockImpRecord({ id: seeded.id, name: 'pr-142', project: 'shop' }));

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 7, signal: 0 });
  };

  writeFileSync(join(ctx.sshDir, 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const close = await ctx.createFeature().open();

  invariant(close);
  onTestFinished(close);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.port,
    username: 'shop/pr-142',
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result.code).toBe(7);
});
