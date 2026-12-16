import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeChangedBlocks } from './write-changed-blocks';

// Writes a disk part's file into a staged folder as it sits in another artifact folder: only the
// blocks with data are written, so a sparse image stays sparse.
export async function writeDiskPart(diskPath: string, directory: string): Promise<void> {
  const target = join(directory, 'rootfs.ext4');

  writeFileSync(target, '');

  await writeChangedBlocks(diskPath, target);
}
