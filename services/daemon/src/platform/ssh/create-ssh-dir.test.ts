import { expect, onTestFinished, test } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSshDir } from './create-ssh-dir';

test('it makes the ssh dir owner-only', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'imp-ssh-dir-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const sshDir = createSshDir(dataDir);

  expect(sshDir).toBe(join(dataDir, 'ssh'));
  expect(statSync(sshDir).mode & 0o777).toBe(0o700);
});
