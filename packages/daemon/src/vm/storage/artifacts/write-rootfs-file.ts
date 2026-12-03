import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeChangedBlocks } from '../write-changed-blocks';

// The tree writer of today: it copies a finished root filesystem into the staged directory, sparse
// as the source is.
export async function writeRootfsFile(rootfsPath: string, directory: string): Promise<void> {
  const rootfs = join(directory, 'rootfs.ext4');

  writeFileSync(rootfs, '');

  await writeChangedBlocks(rootfsPath, rootfs);
}
