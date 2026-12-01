import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateEnv } from '@zgeoff/testing';
import { createStubUnsquashfs } from '../../test-utils/vm/create-stub-unsquashfs';
import { readDriveArch } from './read-drive-arch';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-drive-arch-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('#readDriveArch reads the architecture from the ELF header of the drive agent', async () => {
  const ctx = await setupTest();

  updateEnv('PATH', createStubUnsquashfs({ directory: ctx.directoryPath, machine: 183 }).path);

  const arch = await readDriveArch(join(ctx.directoryPath, 'drive.squashfs'));

  expect(arch).toBe('arm64');
});

test('#readDriveArch reads no architecture when unsquashfs finds no agent', async () => {
  const ctx = await setupTest();

  updateEnv('PATH', ctx.directoryPath);

  const arch = await readDriveArch(join(ctx.directoryPath, 'drive.squashfs'));

  expect(arch).toBeNull();
});
