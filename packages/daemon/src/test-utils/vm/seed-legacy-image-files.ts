import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';

// The files of an image in the layout of a host that has not made one since the migration: a
// folder named for the digest, under the images folder.
export function seedLegacyImageFiles(
  dataDir: string,
  digest: string,
  files?: Readonly<Record<string, string>>,
): void {
  const directory = buildImagePaths(dataDir, digest).directory;

  mkdirSync(directory, { recursive: true });

  for (const [name, content] of Object.entries(files ?? { 'rootfs.ext4': 'rootfs' })) {
    writeFileSync(join(directory, name), content);
  }
}
