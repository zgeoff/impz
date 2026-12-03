import { runChecked } from '../../../platform/process/run-command';
import type { planRootfs } from './plan-rootfs';

// the default features keep resize_inode, which an online grow needs
export async function writeExt4Image(
  root: string,
  image: string,
  plan: ReturnType<typeof planRootfs>,
): Promise<void> {
  await runChecked(['truncate', '-s', String(plan.bytes), image]);

  await runChecked([
    'mkfs.ext4',
    '-q',
    '-F',
    '-L',
    'imp-root',
    ...(plan.inodes === null ? [] : ['-N', String(plan.inodes)]),
    '-d',
    root,
    image,
  ]);
}
