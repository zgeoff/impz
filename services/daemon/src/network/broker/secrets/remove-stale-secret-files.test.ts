import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import invariant from 'tiny-invariant';
import { loadConfig } from '../../../config';
import { createReachPolicy } from '../../../host-net/net/reach-policy';
import {
  createFileRemoval,
  listFileRemovals,
  readSecret,
} from '../../../platform/db/create-checked-grant';
import { writeConsistentCopy } from '../../../platform/db/write-database-copy';
import { createSendWithCA } from '../../../platform/http/send-with-ca';
import { buildStubHostRoutes } from '../../../test-utils/host-net/build-stub-host-routes';
import { createStubGuestNetwork } from '../../../test-utils/host-net/create-stub-guest-network';
import { buildMockGithubAppKey } from '../../../test-utils/network/build-mock-github-app-key';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createTestImpRightsWriter } from '../../../test-utils/platform/create-test-imp-rights-writer';
import { createBroker } from '../broker-service';
import { resolvePublicUpstream } from '../tls/resolve-public-upstream';
import { parseGithubAppFile } from './github-app-file';
import { formatOAuthState } from './parse-oauth-state';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'orphaned-secrets-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const db = await openMigratedCopy(Date.now);

  stack.defer(() => db.destroy());

  const config = loadConfig({ IMP_DATA_DIR: dataDir });

  const reach = createReachPolicy({
    subnet: config.subnet,
    deny: [],
    ipv6: null,
    now: Date.now,
    ...buildStubHostRoutes().deps,
  });

  return { stack, config, db, dataDir, reach, timer: buildStubTickerTimer().timer };
}

test('it keeps aside a value no row of an older database names', async () => {
  const ctx = await setupTest();

  const first = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => first.stop());

  await first.addSecret({ name: 'early', kind: 'github', value: 'ghp_EARLY' });

  const copyPath = join(ctx.dataDir, 'older.sqlite');

  await writeConsistentCopy(ctx.db, copyPath);

  await first.addSecret({ name: 'late', kind: 'npm', value: 'npm_LATE' });
  await first.stop();

  const late = await readSecret(ctx.db, 'late');

  invariant(late);

  const older = await openDatabaseFile(copyPath, Date.now);

  ctx.stack.defer(() => older.destroy());

  const logs = captureImpdLogs();

  const restored = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: older,
    writeImpRights: createTestImpRightsWriter(older),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
    now: () => Date.parse('2026-10-04T05:30:00.000Z'),
  });

  ctx.stack.defer(() => restored.stop());

  const kept = join(ctx.dataDir, 'secrets', '.orphaned', '2026-10-04T05-30-00.000Z');

  const value = await readFile(join(kept, late.valueFile), 'utf8');
  const left = await readdir(join(ctx.dataDir, 'secrets'));

  expect(value).toBe('npm_LATE');
  expect(left).toIncludeSameMembers(['.orphaned', expect.toStartWith('early.')]);

  expect(logs).toStrictEqual([
    `INFO impd.broker kept secret value file ${late.valueFile}, which no database row names, in ${kept}`,
  ]);
});

test('it keeps aside a github-app value file no row names without its installation token', async () => {
  const ctx = await setupTest();

  const key = buildMockGithubAppKey().privateKeyPem;

  await mkdir(join(ctx.dataDir, 'secrets'), { recursive: true });

  await writeFile(
    join(ctx.dataDir, 'secrets', 'app.0123'),
    formatOAuthState({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: key,
      accessToken: 'ghs_SECRETTOKEN',
      idToken: null,
      expiresAt: 2000,
      refreshedAt: 1000,
      status: 'ready',
      error: null,
    }),
  );

  const broker = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
    now: () => Date.parse('2026-10-04T05:30:00.000Z'),
  });

  ctx.stack.defer(() => broker.stop());

  const text = await readFile(
    join(ctx.dataDir, 'secrets', '.orphaned', '2026-10-04T05-30-00.000Z', 'app.0123'),
    'utf8',
  );

  expect(parseGithubAppFile(text)).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: key,
    status: 'ready',
    lastMintAt: 1000,
    error: null,
  });
});

test('it removes the old file of a delete that stopped before removing it, on the next start', async () => {
  const ctx = await setupTest();

  const first = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => first.stop());

  await first.addSecret({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.db, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: the delete's removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await first.deleteSecret('gone');
  await first.stop();

  await rm(oldFile, { recursive: true });
  await writeFile(oldFile, 'ghp_OLD');

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => restarted.stop());

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.db);

  expect(files).toStrictEqual([]);
  expect(recorded).toStrictEqual([]);
});

test('it removes the old file of a replace that stopped before removing it, on the next start', async () => {
  const ctx = await setupTest();

  const first = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => first.stop());

  await first.addSecret({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.db, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: the replace's removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await first.addSecret({ name: 'gone', kind: 'github', value: 'ghp_NEW', replace: true });
  await first.stop();

  await rm(oldFile, { recursive: true });
  await writeFile(oldFile, 'ghp_OLD');

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => restarted.stop());

  const current = await readSecret(ctx.db, 'gone');

  invariant(current);

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.db);

  expect(files).toStrictEqual([current.valueFile]);
  expect(recorded).toStrictEqual([]);
});

test('it keeps the record of a file whose removal fails again, and keeps the file aside of the orphans', async () => {
  const ctx = await setupTest();

  const first = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => first.stop());

  await first.addSecret({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.db, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: every removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await first.deleteSecret('gone');
  await first.stop();

  const logs = captureImpdLogs();

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => restarted.stop());

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.db);

  expect(files).toStrictEqual([saved.valueFile]);
  expect(recorded).toStrictEqual([saved.valueFile]);

  expect(logs).toStrictEqual([
    expect.toStartWith('WARNING impd.broker could not remove an old secret value file: '),
  ]);
});

test('it never removes a recorded file that a row still names', async () => {
  const ctx = await setupTest();

  const first = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => first.stop());

  await first.addSecret({ name: 'kept', kind: 'github', value: 'ghp_KEPT' });
  await first.stop();

  const saved = await readSecret(ctx.db, 'kept');

  invariant(saved);

  await createFileRemoval(ctx.db, saved.valueFile, Date.now());

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: ctx.reach,
  });

  ctx.stack.defer(() => restarted.stop());

  const value = await readFile(join(ctx.dataDir, 'secrets', saved.valueFile), 'utf8');
  const recorded = await listFileRemovals(ctx.db);

  expect(value).toBe('ghp_KEPT');
  expect(recorded).toStrictEqual([]);
});
