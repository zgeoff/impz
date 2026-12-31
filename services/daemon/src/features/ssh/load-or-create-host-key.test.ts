import { expect, onTestFinished, test } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { utils } from 'ssh2';
import { formatKeyFingerprint } from '../../platform/ssh/authorized-keys';
import { createSshDir } from '../../platform/ssh/create-ssh-dir';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { loadOrCreateHostKey, readFingerprint } from './load-or-create-host-key';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-hostkey-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir };
}

test('it writes the host key owner-only', async () => {
  const ctx = await setupTest();

  const sshDir = createSshDir(ctx.dataDir);

  loadOrCreateHostKey(sshDir, () => generateEd25519Key().private);

  expect(statSync(join(ctx.dataDir, 'ssh', 'host_key')).mode & 0o777).toBe(0o600);
});

test('it loads the same host key once it is made', async () => {
  const ctx = await setupTest();

  const sshDir = createSshDir(ctx.dataDir);
  const first = loadOrCreateHostKey(sshDir, () => generateEd25519Key().private);

  expect(loadOrCreateHostKey(sshDir, () => generateEd25519Key().private)).toBe(first);
});

test('it makes an ed25519 host key that ssh2 reads back', async () => {
  const ctx = await setupTest();

  const sshDir = createSshDir(ctx.dataDir);
  const parsed = utils.parseKey(loadOrCreateHostKey(sshDir, () => generateEd25519Key().private));

  expect(parsed).toMatchObject({ type: 'ssh-ed25519' });
});

test('it reads a key’s fingerprint as SHA256 and unpadded base64', () => {
  expect(readFingerprint(generateEd25519Key().private, formatKeyFingerprint)).toMatch(
    /^SHA256:[\w+\/]{43}$/v,
  );
});

test('it rejects a fingerprint of a key it cannot parse', () => {
  expect(() => readFingerprint('garbage', formatKeyFingerprint)).toThrow();
});
