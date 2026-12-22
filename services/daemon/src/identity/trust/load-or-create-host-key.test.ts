import { expect, onTestFinished, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateHostKey } from './load-or-create-host-key';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-host-key-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  return {
    dataDir,
    hostId: '0123456789abcdef0123456789abcdef',
    path: join(dataDir, 'identity', 'host-key.pem'),
  };
}

test('it makes a key document whose kid is the host issuer', async () => {
  const ctx = setupTest();

  const keyLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const key = keyLoaded.key;

  expect(key).toStrictEqual({
    kty: 'OKP',
    crv: 'Ed25519',
    x: expect.stringMatching(/^[\w\-]{43}$/v),
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${ctx.hostId}`,
  });
});

test('it reads the same key on a second start', async () => {
  const ctx = setupTest();

  const firstLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const first = firstLoaded.key;

  const secondLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const second = secondLoaded.key;

  expect(second).toStrictEqual(first);
});

test('it keeps the key file readable by its owner only, in a folder of the owner', async () => {
  const ctx = setupTest();

  await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect({
    file: statSync(ctx.path).mode & 0o777,
    folder: statSync(join(ctx.dataDir, 'identity')).mode & 0o777,
  }).toStrictEqual({ file: 0o600, folder: 0o700 });
});

test('it stores the private key as PKCS8 PEM', async () => {
  const ctx = setupTest();

  await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect(readFileSync(ctx.path, 'utf8')).toStartWith('-----BEGIN PRIVATE KEY-----');
});

test('it fails the start for a file that holds an EC key, and names the file', async () => {
  const ctx = setupTest();

  await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  writeFileSync(
    ctx.path,
    generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
  );

  await expect(loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).rejects.toThrowWithMessage(
    Error,
    /identity\/host-key\.pem is not an Ed25519 private key/v,
  );
});

test('it fails the start for a file that holds no key', async () => {
  const ctx = setupTest();

  await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  writeFileSync(ctx.path, 'not a key');

  await expect(loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).rejects.toThrowWithMessage(
    Error,
    /not an Ed25519 private key/v,
  );
});

test('it closes an existing key file that others can read, and keeps its key', async () => {
  const ctx = setupTest();

  const firstLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const first = firstLoaded.key;

  chmodSync(ctx.path, 0o644);

  const secondLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const second = secondLoaded.key;

  expect({ key: second, mode: statSync(ctx.path).mode & 0o777 }).toStrictEqual({
    key: first,
    mode: 0o600,
  });
});

test('it makes a whole key after a start that died half way through writing one', async () => {
  const ctx = setupTest();
  const folder = join(ctx.dataDir, 'identity');

  mkdirSync(folder, { recursive: true });

  writeFileSync(
    join(folder, 'host-key.pem.0123456789abcdef.tmp'),
    '-----BEGIN PRIVATE KEY-----\nMC4',
  );

  const firstLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const first = firstLoaded.key;

  const secondLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const second = secondLoaded.key;

  expect({ same: second, files: readdirSync(folder).toSorted() }).toStrictEqual({
    same: first,
    files: ['host-key.pem', 'host-key.pem.0123456789abcdef.tmp'],
  });
});

test('it leaves no stray file beside the key it makes', async () => {
  const ctx = setupTest();

  await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect(readdirSync(join(ctx.dataDir, 'identity'))).toStrictEqual(['host-key.pem']);
});

test('it leaves no key file when the write of the key is cut off, and the next start makes one', async () => {
  const ctx = setupTest();
  const loader = join(import.meta.dir, 'load-or-create-host-key.ts');

  // the shell's file size limit cuts every write short, as a full disk or a kill would
  const cutOff = Bun.spawn({
    cmd: [
      'sh',
      '-c',
      'ulimit -f 0; trap "" XFSZ; exec "$0" -e "const m = await import(process.argv[1]); await m.loadOrCreateHostKey(process.argv[2], process.argv[3]);" "$@"',
      process.execPath,
      loader,
      ctx.dataDir,
      ctx.hostId,
    ],
    stdout: 'ignore',
    stderr: 'pipe',
  });

  const [childError] = await Promise.all([new Response(cutOff.stderr).text(), cutOff.exited]);

  const keyFileAfterCutOff = existsSync(ctx.path);

  const keyLoaded = await loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  const key = keyLoaded.key;

  // the child's own error shows that it reached the write and that the cut-off stopped it there
  expect({ childError, keyFileAfterCutOff, kid: key.kid }).toStrictEqual({
    childError: expect.stringMatching(/EFBIG/v),
    keyFileAfterCutOff: false,
    kid: `host:${ctx.hostId}`,
  });
});
