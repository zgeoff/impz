import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateEnv } from '@zgeoff/testing';
import { createSquashfsDrive } from '../../test-utils/vm/create-squashfs-drive';
import { probeSquashfsTools } from '../../test-utils/vm/probe-squashfs-tools';
import { readDriveArch } from './read-drive-arch';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-drive-arch-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test.skipIf(!probeSquashfsTools()).each([
  [62, 'x86_64'],
  [183, 'arm64'],
] as const)(
  '#readDriveArch reads the architecture of a real SquashFS drive whose agent has e_machine %p',
  async (machine, expected) => {
    const ctx = await setupTest();
    const drive = await createSquashfsDrive({ directory: ctx.directoryPath, machine });
    const arch = await readDriveArch(drive);

    expect(arch).toBe(expected);
  },
);

test.skipIf(!probeSquashfsTools())(
  '#readDriveArch refuses a real SquashFS drive that holds no agent',
  async () => {
    const ctx = await setupTest();
    const drive = await createSquashfsDrive({ directory: ctx.directoryPath, machine: null });

    expect(readDriveArch(drive)).rejects.toThrowWithMessage(
      Error,
      `system drive ${drive} holds no /imp-agent that names an architecture`,
    );
  },
);

test('#readDriveArch refuses a drive on a host with no unsquashfs', async () => {
  const ctx = await setupTest();

  updateEnv('PATH', ctx.directoryPath);

  expect(readDriveArch(join(ctx.directoryPath, 'drive.squashfs'))).rejects.toThrow(
    `cannot read the architecture of system drive ${join(ctx.directoryPath, 'drive.squashfs')} with unsquashfs`,
  );
});
