import { runChecked } from '../../../platform/process/run-command';
import type { planRootfs } from './plan-rootfs';
import { readMkfsEnv } from './read-mkfs-env';

// mke2fs -d takes owners, modes and extended attributes from the tar's headers, so impd
// unpacks nothing and needs no privilege to set them. The default features keep resize_inode,
// which an online grow needs.
export async function writeExt4Image(
  tarPath: string,
  image: string,
  plan: ReturnType<typeof planRootfs>,
): Promise<void> {
  await runChecked(['truncate', '-s', String(plan.bytes), image]);

  await runChecked(
    [
      'mkfs.ext4',
      '-q',
      '-F',
      '-L',
      'imp-root',
      ...(plan.inodes === null ? [] : ['-N', String(plan.inodes)]),
      '-d',
      tarPath,
      image,
    ],
    { env: readMkfsEnv() },
  );
}
