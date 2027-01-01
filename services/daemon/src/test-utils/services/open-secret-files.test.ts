import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSecretFiles } from './open-secret-files';

test('it writes a value to the data folder’s secrets folder', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'open-secret-files-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  openSecretFiles(dataDir).write('gh.a1', 'sk-synthetic-1');

  const value = await readFile(join(dataDir, 'secrets', 'gh.a1'), 'utf8');

  expect(value).toBe('sk-synthetic-1');
});
