import { expect, onTestFinished, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

test('it makes a key document whose kid is the host issuer', () => {
  const ctx = setupTest();

  expect(loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).toStrictEqual({
    kty: 'OKP',
    crv: 'Ed25519',
    x: expect.stringMatching(/^[\w\-]{43}$/v),
    alg: 'EdDSA',
    use: 'sig',
    kid: `host:${ctx.hostId}`,
  });
});

test('it reads the same key on a second start', () => {
  const ctx = setupTest();
  const first = loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect(loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).toStrictEqual(first);
});

test('it keeps the key file readable by its owner only, in a folder of the owner', () => {
  const ctx = setupTest();

  loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect({
    file: statSync(ctx.path).mode & 0o777,
    folder: statSync(join(ctx.dataDir, 'identity')).mode & 0o777,
  }).toStrictEqual({ file: 0o600, folder: 0o700 });
});

test('it stores the private key as PKCS8 PEM', () => {
  const ctx = setupTest();

  loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  expect(readFileSync(ctx.path, 'utf8')).toStartWith('-----BEGIN PRIVATE KEY-----');
});

test('it fails the start for a file that holds an EC key, and names the file', () => {
  const ctx = setupTest();

  loadOrCreateHostKey(ctx.dataDir, ctx.hostId);

  writeFileSync(
    ctx.path,
    generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
  );

  expect(() => loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).toThrowWithMessage(
    Error,
    /identity\/host-key\.pem is not an Ed25519 private key/v,
  );
});

test('it fails the start for a file that holds no key', () => {
  const ctx = setupTest();

  loadOrCreateHostKey(ctx.dataDir, ctx.hostId);
  writeFileSync(ctx.path, 'not a key');

  expect(() => loadOrCreateHostKey(ctx.dataDir, ctx.hostId)).toThrowWithMessage(
    Error,
    /not an Ed25519 private key/v,
  );
});
