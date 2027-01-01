import { expect, onTestFinished, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateBrokerCa } from '@impz/daemon/host/features/credential-broker/tls/broker-ca';
import { writeTemplateBrokerCa } from './write-template-broker-ca';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-template-ca-test-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  return { dataDir, caDir: join(dataDir, 'broker', 'ca') };
}

test('it writes a CA that the broker loads in place of making one, and issues leaves from', async () => {
  const ctx = setupTest();

  await writeTemplateBrokerCa(ctx.dataDir);

  const written = readFileSync(join(ctx.caDir, 'ca.pem'), 'utf8');

  const ca = await loadOrCreateBrokerCa(ctx.caDir, Date.now);
  const leaf = await ca.issueLeaf('api.github.com');

  const isSignedByCa = new X509Certificate(leaf.certPem).verify(
    new X509Certificate(written).publicKey,
  );

  expect({ certPem: ca.certPem, isSignedByCa }).toStrictEqual({
    certPem: written,
    isSignedByCa: true,
  });
});

test('it writes the CA key readable by its owner alone', async () => {
  const ctx = setupTest();

  await writeTemplateBrokerCa(ctx.dataDir);

  expect(statSync(join(ctx.caDir, 'ca.key')).mode & 0o777).toStrictEqual(0o600);
});

test('it leaves the CA that a data dir holds already', async () => {
  const ctx = setupTest();

  mkdirSync(ctx.caDir, { recursive: true });
  writeFileSync(join(ctx.caDir, 'ca.pem'), 'kept cert');
  writeFileSync(join(ctx.caDir, 'ca.key'), 'kept key');

  await writeTemplateBrokerCa(ctx.dataDir);

  expect({
    cert: readFileSync(join(ctx.caDir, 'ca.pem'), 'utf8'),
    key: readFileSync(join(ctx.caDir, 'ca.key'), 'utf8'),
  }).toStrictEqual({ cert: 'kept cert', key: 'kept key' });
});
