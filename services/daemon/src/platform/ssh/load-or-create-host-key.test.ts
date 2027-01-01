import { expect, onTestFinished, test } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { utils } from 'ssh2';
import { createSshDir } from './create-ssh-dir';
import { loadOrCreateHostKey } from './load-or-create-host-key';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-hostkey-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir };
}

test('it writes the host key owner-only', async () => {
  const ctx = await setupTest();

  loadOrCreateHostKey(ctx.dataDir);

  expect(statSync(join(ctx.dataDir, 'ssh', 'host_key')).mode & 0o777).toBe(0o600);
});

test('it loads the same host key once it is made', async () => {
  const ctx = await setupTest();

  const first = loadOrCreateHostKey(ctx.dataDir);

  expect(loadOrCreateHostKey(ctx.dataDir)).toStrictEqual(first);
});

test('it makes an ed25519 host key that ssh2 reads back', async () => {
  const ctx = await setupTest();

  const parsed = utils.parseKey(loadOrCreateHostKey(ctx.dataDir).privateKey);

  expect(parsed).toMatchObject({ type: 'ssh-ed25519' });
});

test('it gives a key’s fingerprint as SHA256 and unpadded base64', async () => {
  const ctx = await setupTest();

  expect(loadOrCreateHostKey(ctx.dataDir).fingerprint).toMatch(/^SHA256:[\w+\/]{43}$/v);
});

test('it rejects a stored key that it cannot parse', async () => {
  const ctx = await setupTest();

  await writeFile(join(createSshDir(ctx.dataDir), 'host_key'), 'garbage');

  expect(() => loadOrCreateHostKey(ctx.dataDir)).toThrow();
});
