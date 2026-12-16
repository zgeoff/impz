import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateEnv } from '@zgeoff/testing';
import { createSquashfsDrive } from '../../test-utils/vm/create-squashfs-drive';
import { probeSquashfsTools } from '../../test-utils/vm/probe-squashfs-tools';
import { readDriveArch } from './read-drive-arch';
import type { SpawnUnsquashfsStandIn } from './types';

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
    const arch = await readDriveArch(Bun.spawn, drive);

    expect(arch).toBe(expected);
  },
);

test.skipIf(!probeSquashfsTools())(
  '#readDriveArch refuses a real SquashFS drive that holds no agent',
  async () => {
    const ctx = await setupTest();
    const drive = await createSquashfsDrive({ directory: ctx.directoryPath, machine: null });
    const failure = await readDriveArch(Bun.spawn, drive).catch((error_: unknown) => error_);

    expect(failure).toStrictEqual(
      new Error(`system drive ${drive} holds no /imp-agent that names an architecture`),
    );
  },
);

test('#readDriveArch refuses a drive on a host with no unsquashfs', async () => {
  const ctx = await setupTest();

  updateEnv('PATH', ctx.directoryPath);

  const failure = await readDriveArch(Bun.spawn, join(ctx.directoryPath, 'drive.squashfs')).catch(
    (error_: unknown) => error_,
  );

  expect(failure).toBeInstanceOf(Error);

  expect(failure).toHaveProperty(
    'message',
    expect.stringContaining(
      `cannot read the architecture of system drive ${join(ctx.directoryPath, 'drive.squashfs')} with unsquashfs`,
    ),
  );
});

test('#readDriveArch reads the agent through the spawn it is given', async () => {
  const calls: string[][] = [];

  // an unsquashfs that prints an x86_64 ELF header
  const spawn: SpawnUnsquashfsStandIn = (argv) => {
    calls.push(argv);

    return {
      stdout: new Blob([
        Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0x3e, 0),
      ]).stream(),
      kill: () => {},
    };
  };

  const arch = await readDriveArch(spawn, '/data/system.squashfs');

  expect({ arch, calls }).toStrictEqual({
    arch: 'x86_64',
    calls: [['unsquashfs', '-no-progress', '-cat', '/data/system.squashfs', 'imp-agent']],
  });
});
