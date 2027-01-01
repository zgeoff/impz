import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IdentityTrustDocument } from '@impz/api';
import { checkSessionImp, verifyImpIdentity } from '@impz/client/identity';
import { runCommand } from '@impz/process-bun';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { readImpByName } from '../../../platform/db/list-imps';
import { buildMockBackupConfig } from '../../../test-utils/imp-ops/build-mock-backup-config';
import { buildStubRestic } from '../../../test-utils/imp-ops/build-stub-restic';
import { parseStubJwtSegment } from '../../../test-utils/network/parse-stub-jwt-segment';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createBackupService } from '../../backups/create-backup-service';
import { loadOrCreateIdentity } from './load-or-create-identity';

async function setupTest() {
  const startMs = Date.UTC(2026, 11, 1, 3, 0, 0);

  const root = await mkdtemp(join(tmpdir(), 'identity-'));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  // Each read of the clock moves it on by stepMs, which a test sets to put a
  // switch time between two reads.
  const clock = { nowMs: startMs, stepMs: 0 };
  const tickers = buildStubTickerTimer();
  const directory = join(root, 'broker', 'identity');

  const load = () =>
    loadOrCreateIdentity({
      directory,
      issuer: 'imp-host-a',
      log: buildImpdLog('broker'),
      now: () => {
        const readMs = clock.nowMs;

        clock.nowMs += clock.stepMs;

        return readMs;
      },
      timer: tickers.timer,
    });

  const verify = (
    token: string,
    document: IdentityTrustDocument,
    nowSeconds = Math.floor(clock.nowMs / 1000),
  ) =>
    verifyImpIdentity(token, { issuers: [document], audience: 'tasks.imp.internal', nowSeconds });

  return {
    repoDir: join(root, 'backups'),
    directory,
    clock,
    tickers,
    load,
    verify,
    imp: { id: '0192f3a1-7b2c-7d4e-8f10-3a5b6c7d8e9f', project: null, name: 'dev-7f3a' },
    startSeconds: Math.floor(startMs / 1000),
    decodeHeader: (token: string) => parseStubJwtSegment(token, 0),
    decodeClaims: (token: string) => parseStubJwtSegment(token, 1),
  };
}

test('it makes the key owner-only in an owner-only directory', async () => {
  const ctx = await setupTest();

  ctx.load();

  expect(statSync(ctx.directory).mode & 0o777).toBe(0o700);
  expect(statSync(join(ctx.directory, 'key.pem')).mode & 0o777).toBe(0o600);
});

test('it keeps the same key across starts', async () => {
  const ctx = await setupTest();

  const first = ctx.load().readDocument();

  expect(ctx.load().readDocument()).toStrictEqual(first);
});

test('it prints one P-256 key for the issuer, and retires none', async () => {
  const ctx = await setupTest();

  const document: unknown = ctx.load().readDocument();

  expect(document).toStrictEqual({
    issuer: 'imp-host-a',
    keys: [
      {
        kty: 'EC',
        crv: 'P-256',
        x: expect.any(String),
        y: expect.any(String),
        kid: expect.any(String),
        alg: 'ES256',
        use: 'sig',
      },
    ],
    retire: [],
  });
});

test('it prints no private member in the document', async () => {
  const ctx = await setupTest();

  const printed = JSON.stringify(ctx.load().readDocument());

  expect(printed).not.toContain('"d"');
});

test('it signs a token that its own document verifies, for the imp and the audience', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const token = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  await expect(ctx.verify(token, identity.readDocument())).resolves.toStrictEqual({
    issuer: 'imp-host-a',
    id: ctx.imp.id,
    name: ctx.imp.name,
  });
});

test('it signs claims with a 55 second life and the issuer setting', async () => {
  const ctx = await setupTest();

  const token = ctx.load().mintToken(ctx.imp, 'tasks.imp.internal');

  expect(ctx.decodeClaims(token)).toStrictEqual({
    iss: 'imp-host-a',
    sub: ctx.imp.id,
    aud: 'tasks.imp.internal',
    iat: ctx.startSeconds,
    exp: ctx.startSeconds + 55,
    jti: expect.stringMatching(/^[0-9a-f]{32}$/u),
    imp_name: ctx.imp.name,
  });
});

test('it names the key in the token header by the thumbprint in the document', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const token = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  expect(ctx.decodeHeader(token)).toStrictEqual({
    alg: 'ES256',
    typ: 'JWT',
    kid: identity.readDocument().keys[0]?.kid,
  });
});

test('it signs two tokens with different jti values', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const first = identity.mintToken(ctx.imp, 'tasks.imp.internal');
  const second = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  expect(ctx.decodeClaims(first)['jti']).not.toBe(ctx.decodeClaims(second)['jti']);
});

test('it refuses a switch time that is not in the future', async () => {
  const ctx = await setupTest();

  expect(ctx.load().stageKey(ctx.startSeconds)).toStrictEqual({ kind: 'not-in-future' });
});

test('it prints both keys and retires the old one at the switch time once staged', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const before = identity.readDocument();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const staged = identity.readDocument();

  expect(staged.keys).toHaveLength(2);
  expect(staged.keys[0]).toStrictEqual(before.keys[0]);
  expect(staged.retire).toStrictEqual([{ kid: before.keys[0]?.kid ?? '', at: switchAt }]);
});

test('it refuses a second stage while one waits, which has no cancel', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();

  identity.stageKey(ctx.startSeconds + 600);

  expect(identity.stageKey(ctx.startSeconds + 900)).toStrictEqual({ kind: 'already-staged' });
});

test('it keeps the staged key private in an owner-only file', async () => {
  const ctx = await setupTest();

  ctx.load().stageKey(ctx.startSeconds + 600);

  expect(statSync(join(ctx.directory, 'next.pem')).mode & 0o777).toBe(0o600);
});

test('it signs with the old key one second before the switch time and the new key at it', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;
  const [oldKey] = identity.readDocument().keys;

  identity.stageKey(switchAt);

  const [, newKey] = identity.readDocument().keys;

  ctx.clock.nowMs = (switchAt - 1) * 1000;

  const beforeToken = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  ctx.clock.nowMs = switchAt * 1000;

  const atToken = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  expect([ctx.decodeHeader(beforeToken)['kid'], ctx.decodeHeader(atToken)['kid']]).toStrictEqual([
    oldKey?.kid,
    newKey?.kid,
  ]);
});

test('it deletes the old private key at the switch time and prints the new key only', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;
  const oldPem = readFileSync(join(ctx.directory, 'key.pem'), 'utf8');

  identity.stageKey(switchAt);

  const newPem = readFileSync(join(ctx.directory, 'next.pem'), 'utf8');

  ctx.clock.nowMs = switchAt * 1000;

  const document = identity.readDocument();

  expect(readFileSync(join(ctx.directory, 'key.pem'), 'utf8')).toBe(newPem);
  expect(newPem).not.toBe(oldPem);
  expect(existsSync(join(ctx.directory, 'next.pem'))).toBeFalse();
  expect(existsSync(join(ctx.directory, 'next.json'))).toBeFalse();
  expect(document.keys).toHaveLength(1);
  expect(document.retire).toStrictEqual([]);
});

test('it deletes the old private key at the switch time with no call to the identity', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const newPem = readFileSync(join(ctx.directory, 'next.pem'), 'utf8');

  ctx.clock.nowMs = switchAt * 1000;

  await ctx.tickers.fire('identity-key-switch');

  expect(readFileSync(join(ctx.directory, 'key.pem'), 'utf8')).toBe(newPem);
  expect(existsSync(join(ctx.directory, 'next.pem'))).toBeFalse();
  expect(ctx.tickers.readDelays()).toStrictEqual({});
});

test('it warns of a switch that its timer cannot make, and keeps the old key', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();
  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const oldPem = readFileSync(join(ctx.directory, 'key.pem'), 'utf8');

  await rm(join(ctx.directory, 'next.pem'));

  ctx.clock.nowMs = switchAt * 1000;

  await ctx.tickers.fire('identity-key-switch');

  expect(logs).toStrictEqual([
    expect.toStartWith('ERROR impd.broker could not switch the identity key: ENOENT'),
  ]);

  expect(readFileSync(join(ctx.directory, 'key.pem'), 'utf8')).toBe(oldPem);
  expect(ctx.tickers.readDelays()).toStrictEqual({});
});

test('it signs with the new key when its timer switches but cannot delete the switch time', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();
  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const newKeys = identity.readDocument().keys.slice(1);

  // a folder in the place of the file fails its delete
  await rm(join(ctx.directory, 'next.json'));
  await mkdir(join(ctx.directory, 'next.json'));

  ctx.clock.nowMs = switchAt * 1000;

  await ctx.tickers.fire('identity-key-switch');

  const token = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  expect(ctx.decodeHeader(token)['kid']).toBe(newKeys[0]?.kid);
  expect(identity.readDocument().keys).toStrictEqual(newKeys);

  expect(logs).toStrictEqual([
    expect.toStartWith('WARNING impd.broker could not delete the time of a finished key switch: '),
  ]);
});

test('it waits for the switch time in a timer that ends at that time', async () => {
  const ctx = await setupTest();

  ctx.load().stageKey(ctx.startSeconds + 600);

  expect(ctx.tickers.readDelays()).toStrictEqual({ 'identity-key-switch': 600_000 });
});

test('it waits in steps for a switch time further off than a timer allows', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 20 * 86_400;

  identity.stageKey(switchAt);

  const waits = ctx.tickers.readDelays()['identity-key-switch'] ?? 0;

  ctx.clock.nowMs += waits;

  await ctx.tickers.fire('identity-key-switch');

  expect(ctx.tickers.readDelays()).toStrictEqual({
    'identity-key-switch': switchAt * 1000 - ctx.clock.nowMs,
  });
});

test('it cancels the switch timer when it stops', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();

  identity.stageKey(ctx.startSeconds + 600);
  identity.stop();

  expect(ctx.tickers.readDelays()).toStrictEqual({});
});

test('it signs a token that its verifier accepts when the clock crosses the switch time during the call', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const document = identity.readDocument();

  ctx.clock.nowMs = switchAt * 1000 - 1;
  ctx.clock.stepMs = 1;

  const token = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  await expect(ctx.verify(token, document, switchAt)).resolves.toStrictEqual({
    issuer: 'imp-host-a',
    id: ctx.imp.id,
    name: ctx.imp.name,
  });
});

test('it accepts a new stage once the switch is done', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  ctx.clock.nowMs = switchAt * 1000;

  expect(identity.stageKey(switchAt + 600)).toStrictEqual({ kind: 'staged' });
});

test('it switches at its start when it was down at the switch time', async () => {
  const ctx = await setupTest();

  const switchAt = ctx.startSeconds + 600;
  const first = ctx.load();

  first.stageKey(switchAt);

  const newKeys = first.readDocument().keys.slice(1);

  ctx.clock.nowMs = (switchAt + 3600) * 1000;

  expect(ctx.load().readDocument().keys).toStrictEqual(newKeys);
});

test('it keeps the staged key across a start before the switch time', async () => {
  const ctx = await setupTest();

  const first = ctx.load();

  first.stageKey(ctx.startSeconds + 600);

  expect(ctx.load().readDocument()).toStrictEqual(first.readDocument());
});

test('it drops a staged key that has no switch time, which a crash in the stage leaves', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();

  identity.stageKey(ctx.startSeconds + 600);

  const oldKeys = identity.readDocument().keys.slice(0, 1);

  await rm(join(ctx.directory, 'next.json'));

  expect(ctx.load().readDocument().keys).toStrictEqual(oldKeys);
  expect(existsSync(join(ctx.directory, 'next.pem'))).toBeFalse();
});

test('it refuses, for a service with the old document, a token of the new key before the service has the staged document', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const oldDocument = identity.readDocument();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  ctx.clock.nowMs = switchAt * 1000;

  const token = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  await expect(ctx.verify(token, oldDocument, switchAt)).resolves.toBeNull();
});

test('it accepts, for a service with the staged document, the old key until 55 seconds after the switch and the new key throughout', async () => {
  const ctx = await setupTest();

  const identity = ctx.load();
  const switchAt = ctx.startSeconds + 600;

  identity.stageKey(switchAt);

  const staged = identity.readDocument();

  ctx.clock.nowMs = (switchAt - 1) * 1000;

  const oldToken = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  ctx.clock.nowMs = switchAt * 1000;

  const newToken = identity.mintToken(ctx.imp, 'tasks.imp.internal');

  const results = await Promise.all([
    ctx.verify(oldToken, staged, switchAt + 54),
    ctx.verify(oldToken, staged, switchAt + 55),
    ctx.verify(newToken, staged, switchAt),
    ctx.verify(newToken, staged, switchAt + 60),
  ]);

  expect(results.map((result) => result !== null)).toStrictEqual([true, false, true, true]);
});

test('it tells an imp and its restored copy on another host apart by issuer, and refuses a session record without one', async () => {
  const ctx = await setupTest();

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hostA = await startTestImpd(stack, {
    frozenClockMs: ctx.clock.nowMs,
    env: { IMP_IDENTITY_ISSUER: 'imp-host-a' },
  });

  const hostB = await startTestImpd(stack, {
    frozenClockMs: ctx.clock.nowMs,
    env: { IMP_IDENTITY_ISSUER: 'imp-host-b' },
  });

  const createBackups = (host: TestImpd) =>
    createBackupService({
      ...host.impd.backupWork,
      runCommand,
      dataDir: host.dataDir,
      backup: buildMockBackupConfig(),
      db: host.db,
      openDatabase: openDatabaseFile,
      imps: host.imps,
      storage: host.storage,
      diskBudget: host.diskBudget,
      restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(host.now()) }).restic,
      now: host.now,
    });

  await hostA.createTestImage('base');

  writeFileSync(join(hostA.dataDir, 'images', 'base', 'config.json'), '{}');

  const rule = {
    host: 'tasks.imp.internal',
    header: 'authorization',
    scheme: 'bearer',
    identity: true,
  } as const;

  await hostA.client.secrets.add({ name: 'tasks', kind: 'static', value: 'v1', rules: [rule] });
  await hostB.client.secrets.add({ name: 'tasks', kind: 'static', value: 'v1', rules: [rule] });

  const onA = await hostA.imps.createImp({ name: 'dev' });

  await hostA.client.grants.add({ name: 'dev', secret: 'tasks' });

  // the imp keeps running on host A while its backup restores on host B
  await createBackups(hostA).runBackup();
  await createBackups(hostB).restoreBackup({ all: true });

  const onB = await readImpByName(hostB.db, 'dev');

  invariant(onB);

  // the same key files that each host's broker signs with
  const identityA = loadOrCreateIdentity({
    directory: join(hostA.dataDir, 'broker', 'identity'),
    issuer: 'imp-host-a',
    now: hostA.now,
    log: buildImpdLog('broker'),
  });

  const identityB = loadOrCreateIdentity({
    directory: join(hostB.dataDir, 'broker', 'identity'),
    issuer: 'imp-host-b',
    now: hostB.now,
    log: buildImpdLog('broker'),
  });

  const audience = 'tasks.imp.internal';
  const nowSeconds = Math.floor(hostA.now() / 1000);

  const documentA = await hostA.client.identity.jwks();
  const documentB = await hostB.client.identity.jwks();

  const options = { issuers: [documentA, documentB], audience, nowSeconds };
  const tokenA = identityA.mintToken({ id: onA.id, project: null, name: 'dev' }, audience);
  const tokenB = identityB.mintToken(onB, audience);

  const callerA = await verifyImpIdentity(tokenA, options);
  const callerB = await verifyImpIdentity(tokenB, options);
  const grantsOnB = await hostB.client.grants.listNames({ name: 'dev' });

  const record = { impID: onA.id, impIssuer: 'imp-host-a', impName: 'dev' };

  expect(onB.id).toBe(onA.id);
  expect(grantsOnB).toStrictEqual(['tasks']);

  expect([
    checkSessionImp(callerA, record),
    checkSessionImp(callerB, record),
    checkSessionImp(callerA, { ...record, impIssuer: null }),
  ]).toStrictEqual([
    { kind: 'allowed' },
    { kind: 'refused', reason: 'other-host' },
    { kind: 'refused', reason: 'imp-issuer-unknown' },
  ]);
});
