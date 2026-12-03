import { join } from 'node:path';
import { buildExitError } from '../../../platform/process/run-command';
import { createTarUsageCounter } from './create-tar-usage-counter';
import { planRootfs } from './plan-rootfs';
import { writeExt4Image } from './write-ext4-image';

export async function writeTarRootfs(tarPath: string, directory: string): Promise<void> {
  const argv = ['tar', '-tvv', '--numeric-owner', '--quoting-style=escape', '-f', tarPath];

  // LC_ALL=C keeps tar's listing in English, the form its parser reads.
  const tar = Bun.spawn(argv, {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, LC_ALL: 'C' },
  });

  const [listing, stderr, exitCode] = await Promise.all([
    new Response(tar.stdout).text(),
    new Response(tar.stderr).text(),
    tar.exited,
  ]);

  if (exitCode !== 0) {
    throw buildExitError(argv, { exitCode, stderr });
  }

  const counter = createTarUsageCounter();

  for (const line of listing.split('\n')) {
    if (line !== '') {
      counter.add(line);
    }
  }

  await writeExt4Image(tarPath, join(directory, 'rootfs.ext4'), planRootfs(counter.read()));
}
