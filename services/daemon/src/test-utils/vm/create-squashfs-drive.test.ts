import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createSquashfsDrive } from './create-squashfs-drive';
import { probeSquashfsTools } from './probe-squashfs-tools';

async function setupTest() {
  const directory = await mkdtemp(`${tmpdir()}/imp-squashfs-drive-`);

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test.skipIf(!probeSquashfsTools())('it makes a SquashFS drive that holds the agent', async () => {
  const ctx = await setupTest();
  const drive = await createSquashfsDrive({ directory: ctx.directoryPath, machine: 62 });

  const listed = Bun.spawnSync(['unsquashfs', '-no-progress', '-ls', drive]);

  expect(listed.stdout.toString()).toContain('squashfs-root/imp-agent');
});
