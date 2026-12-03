import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UNPACK_TAR_ARGS, assertUnpacked } from './assert-unpacked';
import { planRootfs } from './plan-rootfs';
import { readTreeUsage } from './read-tree-usage';
import { writeExt4Image } from './write-ext4-image';

export async function writeTarRootfs(tarPath: string, directory: string): Promise<void> {
  const work = join(dirname(directory), `.build-${Bun.randomUUIDv7()}`);
  const root = join(work, 'root');

  // beside the staged directory, so the unpacked tree is never stored; 0700 because its setuid
  // and capability files are live
  mkdirSync(root, { recursive: true, mode: 0o700 });

  try {
    const tar = Bun.spawn([...UNPACK_TAR_ARGS, '-C', root], {
      stdin: Bun.file(tarPath),
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, LC_ALL: 'C' },
    });

    const [stderr, exitCode] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);

    assertUnpacked({ exitCode, stdout: '', stderr });

    const usage = await readTreeUsage(root);

    const plan = planRootfs(usage);

    await writeExt4Image(root, join(directory, 'rootfs.ext4'), plan);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
