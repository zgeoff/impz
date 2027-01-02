import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { CREDENTIAL_TOOLS } from '../../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { createAuthorizedKeys, formatKeyFingerprint } from '../../../platform/ssh/authorized-keys';
import { generateEd25519Key } from '../../../platform/ssh/generate-ed25519-key';
import { requireAnswer } from '../../../test-utils/core/require-answer';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/services/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../../test-utils/services/build-mock-token-ssh-key-record';
import { createToken } from '../../../test-utils/services/create-token';
import { makeTokenCheck } from '../../../test-utils/services/make-token-check';
import { readStoredSecret } from '../../../test-utils/services/read-stored-secret';
import { upsertSecret } from '../../secrets-and-grants/storage/upsert-secret';
import {
  listTokenRecords,
  removeTokenRecord,
  writeTokenRecord,
} from '../storage/list-token-records';
import { loadTokenStore } from './token-store';

async function setupTest() {
  const database = await createTestDatabase();
  const storage = await openStandaloneAccessTables(database.db);

  const removed: string[] = [];
  const grantRemovals: string[] = [];

  const fileKeys = new Set<string>();

  return {
    db: database.db,
    storage,
    removed,
    grantRemovals,
    fileKeys,

    load: (rootToken: string, now: () => number = Date.now) =>
      loadTokenStore({
        tools: CREDENTIAL_TOOLS,
        hostId: 'test',
        storage,
        rootToken,
        now,
        onRemove: (id) => {
          removed.push(id);
        },
        removeGrants: (tokenID) => {
          grantRemovals.push(tokenID);

          return Promise.resolve();
        },
        isFileKey: (blob) => fileKeys.has(blob.toString('base64')),
      }),
  };
}

test('#authenticate takes the root token as root, with every scope and every imp', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  expect(tokens.authenticate('root-secret')).toStrictEqual({
    id: { iss: 'host:test', sub: 'token:root' },
    kind: 'token',
    display: 'root',
    leaseDisplay: 'root',
    grants: [{ scope: 'manage', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: 'root',
    revokedBy: ['root'],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#findById finds root by its id, as a root dashboard session names it', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  expect(tokens.findById('root')).toStrictEqual(tokens.authenticate('root-secret'));
});

test('#list leaves out the root token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  expect(tokens.list()).toStrictEqual([]);
});

test('#create stores the secret only as its hash', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const row = await ctx.db.selectFrom('tokens').selectAll().executeTakeFirstOrThrow();

  expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/u);

  const [, secret = made.secret] = made.secret.split('.');

  expect(JSON.stringify(row)).not.toInclude(secret);
});

test('#create refuses a caller whose token row is gone, and stores no token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const creating = tokens.create(
    { name: 'ci', scope: 'exec' },
    caller,
    makeTokenCheck(ctx.storage, 'gone'),
  );

  await expect(creating).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await listTokenRecords(ctx.storage);

  expect(stored).toStrictEqual([]);
});

test('#create reads the caller first in the transaction that writes the token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const callerRecord = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, callerRecord, []);

  const caller = buildMockPrincipal({
    credentialId: callerRecord.id,
    revokedBy: [callerRecord.id],
  });

  const log = buildStatementLog(ctx.db);

  await createToken(
    tokens,
    { name: 'ci', scope: 'exec' },
    caller,
    makeTokenCheck(ctx.storage, callerRecord.id),
  );

  expect(log.readWriteTransaction('tokens').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" is/u),
  ]);
});

test('#create gives the token and its secret once, as imp_<id>.<secret>', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret', () => 1_800_000_000_000);

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  expect(made).toStrictEqual({
    token: {
      name: 'ci',
      scope: 'exec',
      imps: ['dev-*'],
      grantable: [],
      staleGrantable: [],
      imageRefPrefix: null,
      sshKeys: [],
      createdAt: new Date(1_800_000_000_000),
    },
    secret: expect.toStartWith('imp_'),
  });

  expect(made.secret).toMatch(/^imp_[\w-]{16}\.[\w-]{43}$/u);
});

test('#authenticate takes a made token’s secret after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const made = await createToken(
    before,
    { name: 'ci', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  const restarted = await ctx.load('root-secret');

  expect(restarted.authenticate(made.secret)).toStrictEqual({
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'token',
    display: 'ci',
    leaseDisplay: 'ci',
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('#list lists a made token after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret', () => 1_800_000_000_000);

  await createToken(before, { name: 'ci', scope: 'exec', imps: ['dev-*'] }, buildMockPrincipal());

  const restarted = await ctx.load('root-secret');

  expect(restarted.list()).toStrictEqual([
    {
      name: 'ci',
      scope: 'exec',
      imps: ['dev-*'],
      sshKeys: [],
      grantable: [],
      imageRefPrefix: null,
      createdAt: new Date(1_800_000_000_000),
    },
  ]);
});

test('#list sorts tokens by name', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'web', scope: 'read', imps: null }, buildMockPrincipal());
  await createToken(tokens, { name: 'ci', scope: 'read', imps: null }, buildMockPrincipal());

  expect(tokens.list().map((token) => token.name)).toStrictEqual(['ci', 'web']);
});

test.each([
  ['', 'an empty secret'],
  ['root-secret ', 'the root token with a space added'],
  ['root-secre', 'the root token cut short'],
  ['imp_nosuchid000000.c2VjcmV0', 'a made token’s form with an unknown id'],
])('#authenticate takes nobody from %p, %s', async (secret) => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'ci', scope: 'read', imps: null }, buildMockPrincipal());

  expect(tokens.authenticate(secret)).toBeNull();
});

test('#authenticate takes nobody from an unknown id with a made token’s real secret', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [, secret = ''] = made.secret.slice('imp_'.length).split('.');

  expect(tokens.authenticate(`imp_nosuchid00000000.${secret}`)).toBeNull();
});

test('#authenticate takes nobody from a made token with its secret changed', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [id] = made.secret.split('.');

  expect(tokens.authenticate(`${String(id)}.${'A'.repeat(43)}`)).toBeNull();
});

test('#authenticate takes nobody from a made token with its secret left out', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [id] = made.secret.split('.');

  expect(tokens.authenticate(`${String(id)}.`)).toBeNull();
});

test('#authenticate takes nobody from a made token with a part added', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  expect(tokens.authenticate(`${made.secret}.extra`)).toBeNull();
});

test('#authenticate takes nobody from a made token with its dot left out', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  expect(tokens.authenticate(made.secret.replace('.', ''))).toBeNull();
});

test('#authenticate takes nobody for a stored hash that is not a SHA-256 digest', async () => {
  const ctx = await setupTest();

  await writeTokenRecord(
    ctx.storage,
    buildMockTokenRecord({ id: 'abcdefghijklmnop', secretHash: 'abcd' }),
    [],
  );

  const tokens = await ctx.load('root-secret');

  expect(tokens.authenticate('imp_abcdefghijklmnop.c2VjcmV0')).toBeNull();
});

test('#remove ends a token’s secret', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  await tokens.remove('ci');

  expect(tokens.authenticate(made.secret)).toBeNull();
});

test('#remove ends a token’s id, as a dashboard session names it', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await tokens.remove('ci');

  expect(tokens.findById(tokenId)).toBeNull();
});

test('#remove reports the token’s id so what it opened ends', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await tokens.remove('ci');

  expect(ctx.removed).toStrictEqual([tokenId]);
});

test('#remove ends the grants the token approved', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'ci', scope: 'read', imps: null },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await tokens.remove('ci');

  expect(ctx.grantRemovals).toStrictEqual([tokenId]);
});

test('#remove refuses a name no token has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(tokens.remove('ci')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'token ci not found',
  });
});

test('#create refuses a name a token has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'ci', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(
    tokens.create({ name: 'ci', scope: 'exec', imps: null }, buildMockPrincipal()),
  ).resolves.toMatchObject({
    code: 'CONFLICT',
    message: 'token ci already exists',
  });
});

test('#create refuses the name root', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(
    tokens.create({ name: 'root', scope: 'read', imps: null }, buildMockPrincipal()),
  ).resolves.toMatchObject({
    code: 'CONFLICT',
    message: 'token root already exists',
  });
});

test('#addKey binds a key to a token and gives the key as the API shows it', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@desk`;

  await createToken(tokens, { name: 'dev', scope: 'exec', imps: ['dev-*'] }, buildMockPrincipal());

  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  const added = await tokens.addKey('dev', line);

  expect(added).toStrictEqual({
    fingerprint: formatKeyFingerprint(blob),
    type: 'ssh-ed25519',
    comment: 'me@desk',
  });
});

test('#list lists a token’s keys after a restart, made with it or added after', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const laptop = `${generateEd25519Key().public} me@laptop`;
  const desk = `${generateEd25519Key().public} me@desk`;

  await createToken(
    before,
    { name: 'dev', scope: 'exec', imps: ['dev-*'], sshKeys: [laptop] },
    buildMockPrincipal(),
  );

  await before.addKey('dev', desk);

  const laptopBlob = Buffer.from(laptop.split(' ')[1] ?? '', 'base64');
  const deskBlob = Buffer.from(desk.split(' ')[1] ?? '', 'base64');

  const restarted = await ctx.load('root-secret');

  expect(restarted.list()[0]?.sshKeys).toStrictEqual([
    {
      fingerprint: formatKeyFingerprint(laptopBlob),
      type: 'ssh-ed25519',
      comment: 'me@laptop',
    },
    {
      fingerprint: formatKeyFingerprint(deskBlob),
      type: 'ssh-ed25519',
      comment: 'me@desk',
    },
  ]);
});

test('#findSshKey logs a bound key in as its token, after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  const made = await createToken(
    before,
    {
      name: 'dev',
      scope: 'exec',
      imps: ['dev-*'],
      sshKeys: [line],
    },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  const restarted = await ctx.load('root-secret');

  expect(restarted.findSshKey(blob)).toStrictEqual({
    key: { type: 'ssh-ed25519', blob, comment: 'me@laptop', verify: expect.toBeFunction() },
    keyId: expect.toBeString(),
    principal: {
      id: { iss: 'host:test', sub: `token:${tokenId}` },
      kind: 'ssh',
      display: 'dev',
      leaseDisplay: 'dev',
      grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
      grantable: [],
      imageRefPrefix: null,
      credentialId: expect.toBeString(),
      revokedBy: [tokenId, expect.toBeString()],
      expiresAt: null,
      impId: null,
      canOwn: true,
    },
  });
});

test('#findSshKey gives two keys of one token each its own key ID as credential', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const first = `${generateEd25519Key().public} me@laptop`;
  const second = `${generateEd25519Key().public} me@desk`;

  await createToken(
    tokens,
    { name: 'dev', scope: 'exec', imps: null, sshKeys: [first, second] },
    buildMockPrincipal(),
  );

  const found = [first, second].map((line) =>
    tokens.findSshKey(Buffer.from(line.split(' ')[1] ?? '', 'base64')),
  );

  expect(found.map((each) => each?.principal.credentialId)).toStrictEqual(
    found.map((each) => each?.keyId),
  );

  expect(found[0]?.principal.credentialId).not.toBe(found[1]?.principal.credentialId);
});

test('#findSshKey finds nothing for a key no token holds', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(
    tokens,
    {
      name: 'dev',
      scope: 'exec',
      imps: null,
      sshKeys: [`${generateEd25519Key().public} me@laptop`],
    },
    buildMockPrincipal(),
  );

  const [, other = ''] = generateEd25519Key().public.split(' ');

  expect(tokens.findSshKey(Buffer.from(other, 'base64'))).toBeNull();
});

test('#load skips a stored key that no longer parses, and keeps its token', async () => {
  const ctx = await setupTest();

  const record = buildMockTokenRecord({ name: 'dev' });

  await writeTokenRecord(ctx.storage, record, [
    buildMockTokenSshKeyRecord({ tokenId: record.id, publicKey: 'ssh-ed25519 !!!' }),
  ]);

  const tokens = await ctx.load('root-secret');

  expect(tokens.list()).toStrictEqual([
    {
      name: 'dev',
      scope: record.scope,
      imps: record.imps,
      grantable: [],
      imageRefPrefix: null,
      sshKeys: [],
      createdAt: record.createdAt,
    },
  ]);
});

test('#addKey refuses a key bound to another token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
  const fingerprint = formatKeyFingerprint(blob);

  await createToken(
    tokens,
    { name: 'a', scope: 'read', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  await createToken(tokens, { name: 'b', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(tokens.addKey('b', line)).resolves.toMatchObject({
    code: 'CONFLICT',
    message: `key ${fingerprint} is bound to a token`,
  });
});

test('#create refuses the same key given twice', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  await expect(
    tokens.create(
      { name: 'c', scope: 'read', imps: null, sshKeys: [line, line] },
      buildMockPrincipal(),
    ),
  ).resolves.toMatchObject({ code: 'CONFLICT', message: 'the same key is given twice' });
});

test('#create makes no token when one of its keys is refused', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  await expect(
    tokens.create(
      { name: 'c', scope: 'read', imps: null, sshKeys: [line, line] },
      buildMockPrincipal(),
    ),
  ).resolves.toMatchObject({ code: 'CONFLICT' });

  expect(tokens.list()).toStrictEqual([]);
});

test('#addKey refuses a key authorized_keys lists', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} in the file`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  ctx.fileKeys.add(blob.toString('base64'));

  await createToken(tokens, { name: 'b', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(tokens.addKey('b', line)).resolves.toMatchObject({
    code: 'CONFLICT',
    message: `key ${formatKeyFingerprint(blob)} is in authorized_keys, where it has every imp; delete that line, then bind it`,
  });
});

test('#addKey refuses a key that a group-writable authorized_keys lists', async () => {
  const ctx = await setupTest();
  const directory = await mkdtemp(join(tmpdir(), 'imp-tokens-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const keysPath = join(directory, 'authorized_keys');
  const key = generateEd25519Key();
  const blob = Buffer.from(key.public.split(' ')[1] ?? '', 'base64');

  writeFileSync(keysPath, `${key.public}\n`);
  chmodSync(keysPath, 0o666);

  const tokens = await loadTokenStore({
    tools: CREDENTIAL_TOOLS,
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    storage: ctx.storage,
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: () => {},
    isFileKey: createAuthorizedKeys(keysPath).probeListed,
  });

  await createToken(tokens, { name: 'ci', scope: 'exec', imps: null }, buildMockPrincipal());

  await expect(tokens.addKey('ci', key.public)).resolves.toMatchObject({
    code: 'CONFLICT',
    message: `key ${formatKeyFingerprint(blob)} is in authorized_keys, where it has every imp; delete that line, then bind it`,
  });
});

test('#addKey refuses a name no token has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(
    tokens.addKey('nobody', `${generateEd25519Key().public} me@laptop`),
  ).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'token nobody not found',
  });
});

test.each([
  ['not a key', 'not an SSH public key: options are not supported; put the key type first'],
  [
    'restrict ssh-ed25519 AAAA',
    'not an SSH public key: options are not supported; put the key type first',
  ],
  ['ssh-dss AAAA', 'not an SSH public key: ssh-dss keys are not supported'],
])('#addKey refuses the line %p', async (line, message) => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'ci', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(tokens.addKey('ci', line)).resolves.toMatchObject({ code: 'BAD_REQUEST', message });
});

test('#addKey refuses a key whose data does not parse', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'ci', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(tokens.addKey('ci', 'ssh-ed25519 !!!')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.toStartWith('not an SSH public key: '),
  });
});

test('#addKey refuses a 17th key', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(
    tokens,
    {
      name: 'ci',
      scope: 'read',
      imps: null,
      sshKeys: Array.from({ length: 16 }, () => generateEd25519Key().public),
    },
    buildMockPrincipal(),
  );

  await expect(tokens.addKey('ci', generateEd25519Key().public)).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'token ci holds 16 keys, the most it may',
  });
});

test('#removeKey refuses to unbind a key authorized_keys lists since it was bound', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
  const fingerprint = formatKeyFingerprint(blob);

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: ['dev-*'], sshKeys: [line] },
    buildMockPrincipal(),
  );

  ctx.fileKeys.add(blob.toString('base64'));

  await expect(tokens.removeKey('a', fingerprint)).resolves.toMatchObject({
    code: 'CONFLICT',
    message: `key ${fingerprint} is in authorized_keys too, where it has every imp; delete that line, then unbind it`,
  });
});

test('#removeKey leaves a key authorized_keys lists bound to its token after the refusal', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: ['dev-*'], sshKeys: [line] },
    buildMockPrincipal(),
  );

  ctx.fileKeys.add(blob.toString('base64'));

  const refused = await tokens.removeKey('a', formatKeyFingerprint(blob));

  expect(refused).toMatchObject({ code: 'CONFLICT' });
  expect(tokens.findSshKey(blob)?.principal.display).toBe('a');
});

test('#remove refuses a token while authorized_keys lists one of its keys, which stays bound', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: ['dev-*'], sshKeys: [line] },
    buildMockPrincipal(),
  );

  ctx.fileKeys.add(blob.toString('base64'));

  await expect(tokens.remove('a')).resolves.toMatchObject({
    code: 'CONFLICT',
    message: `key ${formatKeyFingerprint(blob)} is in authorized_keys too, where it has every imp; delete that line, then unbind it`,
  });

  expect(tokens.findSshKey(blob)?.principal.display).toBe('a');
  expect(ctx.removed).toStrictEqual([]);
});

test('#remove takes a token whose key authorized_keys no longer lists', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: ['dev-*'], sshKeys: [line] },
    buildMockPrincipal(),
  );

  ctx.fileKeys.add(blob.toString('base64'));

  const listed = await tokens.remove('a');

  ctx.fileKeys.clear();

  const unlisted = await tokens.remove('a');

  expect([listed, unlisted]).toStrictEqual([expect.objectContaining({ code: 'CONFLICT' }), null]);
  expect(tokens.findSshKey(blob)).toBeNull();
});

test('#removeKey unbinds a key and reports its id', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  const bound = tokens.findSshKey(blob);

  invariant(bound);

  await tokens.removeKey('a', formatKeyFingerprint(blob));

  expect(tokens.findSshKey(blob)).toBeNull();
  expect(ctx.removed).toStrictEqual([bound.keyId]);
});

test('#addKey binds a key again under a new id', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  const first = tokens.findSshKey(blob);

  invariant(first);

  await tokens.removeKey('a', formatKeyFingerprint(blob));
  await tokens.addKey('a', line);

  const again = tokens.findSshKey(blob);

  invariant(again);

  expect(again.keyId).not.toBe(first.keyId);
});

test('#remove ends a token’s keys and reports the token’s id', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  const made = await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await tokens.remove('a');

  expect(tokens.findSshKey(blob)).toBeNull();
  expect(ctx.removed).toStrictEqual([tokenId]);
});

test('#create binds a key a removed token held', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  await createToken(
    tokens,
    { name: 'a', scope: 'exec', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  await tokens.remove('a');

  await createToken(
    tokens,
    { name: 'b', scope: 'read', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  expect(tokens.findSshKey(blob)?.principal.display).toBe('b');
});

test('#removeKey refuses a fingerprint no key has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(tokens, { name: 'a', scope: 'read', imps: null }, buildMockPrincipal());

  await expect(tokens.removeKey('a', 'SHA256:nothing')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'ssh-key SHA256:nothing not found',
  });
});

test('#removeKey refuses a key bound to another token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;
  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
  const fingerprint = formatKeyFingerprint(blob);

  await createToken(tokens, { name: 'a', scope: 'read', imps: null }, buildMockPrincipal());

  await createToken(
    tokens,
    { name: 'b', scope: 'read', imps: null, sshKeys: [line] },
    buildMockPrincipal(),
  );

  await expect(tokens.removeKey('a', fingerprint)).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: `ssh-key ${fingerprint} not found`,
  });
});

test('#removeKey refuses a name no token has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(tokens.removeKey('nobody', 'SHA256:nothing')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'token nobody not found',
  });
});

test('#loadTokenStore offers no change to a token’s scope or imps in place', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  expect(Object.keys(tokens)).toIncludeSameMembers([
    'list',
    'readTokens',
    'create',
    'update',
    'remove',
    'addKey',
    'removeKey',
    'findSshKey',
    'authenticate',
    'findById',
    'createRestored',
  ]);
});

test('#create binds a grantable list to each secret’s generation now', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });

  const gh = await readStoredSecret(ctx.db, 'gh');
  const npm = await readStoredSecret(ctx.db, 'npm');

  const made = await createToken(
    tokens,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['gh', 'npm'],
    },
    buildMockPrincipal(),
  );

  invariant(gh);
  invariant(npm);

  expect(tokens.authenticate(made.secret)?.grantable).toStrictEqual([
    { name: 'gh', generation: gh.generation },
    { name: 'npm', generation: npm.generation },
  ]);
});

test('#authenticate gives a made token’s grantable list, after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  const gh = await readStoredSecret(ctx.db, 'gh');

  const made = await createToken(
    before,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  const restarted = await ctx.load('root-secret');

  invariant(gh);

  expect(restarted.authenticate(made.secret)?.grantable).toStrictEqual([
    { name: 'gh', generation: gh.generation },
  ]);
});

test('#authenticate gives a made token’s image ref prefix, after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const made = await createToken(
    before,
    {
      name: 'tansy',
      scope: 'manage',
      imps: ['tansy-*'],
      imageRefPrefix: 'ghcr.io/zgeoff/tansy-',
    },
    buildMockPrincipal(),
  );

  const restarted = await ctx.load('root-secret');

  expect(restarted.authenticate(made.secret)?.imageRefPrefix).toBe('ghcr.io/zgeoff/tansy-');
});

test('#update takes a token’s image ref prefix away and keeps its grantable list', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  const gh = await readStoredSecret(ctx.db, 'gh');

  const made = await createToken(
    tokens,
    {
      name: 'tansy',
      scope: 'manage',
      imps: ['tansy-*'],
      grantable: ['gh'],
      imageRefPrefix: 'ghcr.io/zgeoff/tansy-',
    },
    buildMockPrincipal(),
  );

  await tokens.update('tansy', { imageRefPrefix: null });

  const restarted = await ctx.load('root-secret');

  invariant(gh);

  expect(restarted.authenticate(made.secret)).toMatchObject({
    grantable: [{ name: 'gh', generation: gh.generation }],
    imageRefPrefix: null,
  });
});

test('#update refuses an image ref prefix for a token below manage', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(
    tokens,
    { name: 'viewer', scope: 'exec', imps: ['tansy-*'] },
    buildMockPrincipal(),
  );

  await expect(
    tokens.update('viewer', { imageRefPrefix: 'ghcr.io/zgeoff/tansy-' }),
  ).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a token that may add images needs a manage grant and none on all imps',
  });
});

test('#list shows a grantable list by name, after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  await createToken(
    before,
    { name: 'agent', scope: 'manage', imps: ['dev-*'], grantable: ['gh'] },
    buildMockPrincipal(),
  );

  const restarted = await ctx.load('root-secret');

  expect(restarted.list()[0]?.grantable).toStrictEqual(['gh']);
});

test('#findSshKey gives a key’s login its token’s grantable list, after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const line = `${generateEd25519Key().public} me@laptop`;

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  const gh = await readStoredSecret(ctx.db, 'gh');

  await createToken(
    before,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      sshKeys: [line],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');

  const restarted = await ctx.load('root-secret');

  invariant(gh);

  expect(restarted.findSshKey(blob)?.principal.grantable).toStrictEqual([
    { name: 'gh', generation: gh.generation },
  ]);
});

test('#create refuses a grantable list for a host-wide token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  await expect(
    tokens.create(
      { name: 'a', scope: 'manage', imps: null, grantable: ['gh'] },
      buildMockPrincipal(),
    ),
  ).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a token that may grant secrets needs a manage grant and none on all imps',
  });
});

test('#create refuses a grantable list for a token below manage', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  await expect(
    tokens.create(
      { name: 'b', scope: 'exec', imps: ['dev-*'], grantable: ['gh'] },
      buildMockPrincipal(),
    ),
  ).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a token that may grant secrets needs a manage grant and none on all imps',
  });
});

test('#create refuses a grantable list naming a secret that does not exist', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(
    tokens.create(
      { name: 'c', scope: 'manage', imps: ['dev-*'], grantable: ['nope'] },
      buildMockPrincipal(),
    ),
  ).resolves.toMatchObject({ code: 'NOT_FOUND', data: { kind: 'secret', name: 'nope' } });
});

test('#update binds a new list to each secret’s generation now', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret', () => 1_800_000_000_000);

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });

  await createToken(
    tokens,
    { name: 'agent', scope: 'manage', imps: ['dev-*'], grantable: ['gh'] },
    buildMockPrincipal(),
  );

  const updated = await tokens.update('agent', { grantable: ['npm'] });

  expect(updated).toStrictEqual({
    token: {
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['npm'],
      staleGrantable: [],
      imageRefPrefix: null,
      sshKeys: [],
      createdAt: new Date(1_800_000_000_000),
    },
    droppedGrants: 0,
  });
});

test('#update reports the stale names of the list it wrote, whatever a concurrent update does', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'alpha', kind: 'static', rules: [], valueFile: 'alpha' });
  await seedSecret(ctx, { name: 'beta', kind: 'static', rules: [], valueFile: 'beta' });

  await createToken(
    tokens,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['alpha', 'beta'],
    },
    buildMockPrincipal(),
  );

  const storage = await openStandaloneSecretTables(ctx.db);

  await upsertSecret(
    storage,
    {
      name: 'beta',
      kind: 'static',
      rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
      valueFile: 'beta-2',
    },
    true,
  );

  const [kept] = await Promise.all([
    tokens.update('agent', { generations: {} }),
    tokens.update('agent', { grantable: ['alpha'] }),
  ]);

  expect(requireAnswer(kept).token).toMatchObject({
    grantable: ['alpha', 'beta'],
    staleGrantable: ['beta'],
  });
});

test('#update gives the token’s next caller the new list', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });

  const npm = await readStoredSecret(ctx.db, 'npm');

  const made = await createToken(
    tokens,
    { name: 'agent', scope: 'manage', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  await tokens.update('agent', { grantable: ['npm'] });

  invariant(npm);

  expect(tokens.authenticate(made.secret)?.grantable).toStrictEqual([
    { name: 'npm', generation: npm.generation },
  ]);
});

test('#update refuses a name no token has', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await expect(tokens.update('nobody', { grantable: [] })).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'token nobody not found',
  });
});

test('#update refuses a token removed from the database since it was loaded', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'agent', scope: 'manage', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const [tokenId = ''] = made.secret.slice('imp_'.length).split('.');

  await removeTokenRecord(ctx.storage, tokenId);

  await expect(tokens.update('agent', { grantable: [] })).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'token agent not found',
  });
});

test('#update refuses a secret that does not exist', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(
    tokens,
    { name: 'agent', scope: 'manage', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  await expect(tokens.update('agent', { grantable: ['nope'] })).resolves.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'secret', name: 'nope' },
  });
});

test('#update refuses a list for a host-wide token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await createToken(tokens, { name: 'host', scope: 'manage', imps: null }, buildMockPrincipal());

  await expect(tokens.update('host', { grantable: ['gh'] })).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a token that may grant secrets needs a manage grant and none on all imps',
  });
});

test('#createRestored brings a token back with its key, which logs in as the token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const [type = '', base64 = ''] = generateEd25519Key().public.split(' ');
  const blob = Buffer.from(base64, 'base64');
  const record = buildMockTokenRecord({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const key = buildMockTokenSshKeyRecord({
    tokenId: record.id,
    fingerprint: formatKeyFingerprint(blob),
    publicKey: `${type} ${base64}`,
    comment: 'me@laptop',
  });

  const result = await tokens.createRestored([record], [key]);

  expect(result).toStrictEqual({ restored: ['dev'], skipped: [] });

  expect(tokens.findSshKey(blob)?.principal).toMatchObject({
    display: 'dev',
    id: { sub: `token:${record.id}` },
  });
});

test('#createRestored writes a restored token through, so it is there after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  await before.createRestored([buildMockTokenRecord({ name: 'dev' })], []);

  const restarted = await ctx.load('root-secret');

  expect(restarted.list().map((token) => token.name)).toStrictEqual(['dev']);
});

test('#createRestored leaves out a token whose name the store has, and keeps the store’s own', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const made = await createToken(
    tokens,
    { name: 'dev', scope: 'exec', imps: null },
    buildMockPrincipal(),
  );

  const [madeId = ''] = made.secret.slice('imp_'.length).split('.');

  const result = await tokens.createRestored([buildMockTokenRecord({ name: 'dev' })], []);

  expect(result).toStrictEqual({
    restored: [],
    skipped: [{ name: 'dev', reason: 'a token named dev exists' }],
  });

  expect(tokens.authenticate(made.secret)?.credentialId).toBe(madeId);
});

test('#createRestored leaves out a token named root', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');
  const result = await tokens.createRestored([buildMockTokenRecord({ name: 'root' })], []);

  expect(result).toStrictEqual({
    restored: [],
    skipped: [{ name: 'root', reason: 'a token named root exists' }],
  });
});

test('#createRestored binds a key once when the backup lists it twice for one token', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const [type = '', base64 = ''] = generateEd25519Key().public.split(' ');
  const blob = Buffer.from(base64, 'base64');
  const record = buildMockTokenRecord({ name: 'dev' });

  const first = buildMockTokenSshKeyRecord({
    tokenId: record.id,
    fingerprint: formatKeyFingerprint(blob),
    publicKey: `${type} ${base64}`,
  });

  const second = buildMockTokenSshKeyRecord({
    tokenId: record.id,
    fingerprint: formatKeyFingerprint(blob),
    publicKey: `${type} ${base64}`,
  });

  const result = await tokens.createRestored([record], [first, second]);

  expect(result).toStrictEqual({
    restored: ['dev'],
    skipped: [
      {
        name: 'dev',
        reason: `key ${formatKeyFingerprint(blob)} is bound here already or in authorized_keys`,
      },
    ],
  });

  expect(tokens.list()[0]?.sshKeys).toHaveLength(1);
});

test('#createRestored restores a token without a key that authorized_keys lists', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const [type = '', base64 = ''] = generateEd25519Key().public.split(' ');
  const blob = Buffer.from(base64, 'base64');
  const record = buildMockTokenRecord({ name: 'dev' });

  ctx.fileKeys.add(base64);

  const key = buildMockTokenSshKeyRecord({
    tokenId: record.id,
    fingerprint: formatKeyFingerprint(blob),
    publicKey: `${type} ${base64}`,
  });

  const result = await tokens.createRestored([record], [key]);

  expect(result).toStrictEqual({
    restored: ['dev'],
    skipped: [
      {
        name: 'dev',
        reason: `key ${formatKeyFingerprint(blob)} is bound here already or in authorized_keys`,
      },
    ],
  });

  expect(tokens.findSshKey(blob)).toBeNull();
});

test('#create refuses with FORBIDDEN a grant that none of the caller’s grants covers', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: { projects: ['shop'] } }] });

  const creating = tokens.create(
    {
      name: 'ci',
      grants: [
        { scope: 'exec', on: { projects: ['shop'] } },
        { scope: 'manage', on: { projects: ['shop'] } },
      ],
    },
    caller,
  );

  await expect(creating).resolves.toMatchObject({ code: 'FORBIDDEN' });

  expect(tokens.list()).toStrictEqual([]);
});

test('#create refuses with FORBIDDEN the legacy grant that the caller’s grants do not cover', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const caller = buildMockPrincipal({ grants: [{ scope: 'exec', on: { names: ['dev-*'] } }] });
  const creating = tokens.create({ name: 'ci', scope: 'exec', imps: null }, caller);

  await expect(creating).resolves.toMatchObject({ code: 'FORBIDDEN' });
});

test('#create refuses a self grant with BAD_REQUEST', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  const creating = tokens.create(
    { name: 'ci', grants: [{ scope: 'exec', on: 'self' }] },
    buildMockPrincipal(),
  );

  await expect(creating).resolves.toMatchObject({ code: 'BAD_REQUEST' });
});

test('#authenticate gives a token made with grants those grants after a restart', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const made = await createToken(
    before,
    { name: 'ci', grants: [{ scope: 'exec', on: { projects: ['shop'] } }] },
    buildMockPrincipal(),
  );

  const restarted = await ctx.load('root-secret');

  expect(restarted.authenticate(made.secret)?.grants).toStrictEqual([
    { scope: 'exec', on: { projects: ['shop'] } },
  ]);
});

test('#create stores the highest scope and the name globs of the grants as scope and imps', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await createToken(
    tokens,
    {
      name: 'ci',
      grants: [
        { scope: 'read', on: { names: ['web-*'] } },
        { scope: 'exec', on: { names: ['dev-*'] } },
      ],
    },
    buildMockPrincipal(),
  );

  const records = await listTokenRecords(ctx.storage);

  expect(records).toMatchObject([
    {
      scope: 'exec',
      imps: ['web-*', 'dev-*'],
      grants: [
        { scope: 'read', on: { names: ['web-*'] } },
        { scope: 'exec', on: { names: ['dev-*'] } },
      ],
    },
  ]);
});

test('#authenticate gives a token row with no grants the grant of its scope and imps', async () => {
  const ctx = await setupTest();

  const record = buildMockTokenRecord({ scope: 'exec', imps: ['dev-*'], grants: null });

  await writeTokenRecord(ctx.storage, record, []);

  const tokens = await ctx.load('root-secret');

  expect(tokens.findById(record.id)?.grants).toStrictEqual([
    { scope: 'exec', on: { names: ['dev-*'] } },
  ]);
});

test.each([
  ['text that is not JSON', '[{"scope"'],
  ['JSON of the wrong shape', '[{"scope":"admin"}]'],
])(
  '#load starts with a token whose stored grants are %s, and does not know the token',
  async (_label, stored) => {
    const ctx = await setupTest();

    const record = buildMockTokenRecord({ scope: 'read', imps: null });

    await writeTokenRecord(ctx.storage, record, []);
    await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE id = ?', [stored, record.id]);

    const tokens = await ctx.load('root-secret');

    expect(tokens.findById(record.id)).toBeNull();
  },
);

test('#createRestored brings a token back with its grants', async () => {
  const ctx = await setupTest();
  const before = await ctx.load('root-secret');

  const record = buildMockTokenRecord({
    name: 'dev',
    scope: 'exec',
    imps: [],
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
  });

  await before.createRestored([record], []);

  const restarted = await ctx.load('root-secret');

  expect(restarted.findById(record.id)?.grants).toStrictEqual([
    { scope: 'exec', on: { projects: ['shop'] } },
  ]);
});

test('#create refuses grantable for grants that include all imps or no manage', async () => {
  const ctx = await setupTest();
  const tokens = await ctx.load('root-secret');

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  const creating = tokens.create(
    {
      name: 'agent',
      grants: [
        { scope: 'manage', on: { projects: ['shop'] } },
        { scope: 'read', on: 'all' },
      ],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  await expect(creating).resolves.toMatchObject({ code: 'BAD_REQUEST' });
});
