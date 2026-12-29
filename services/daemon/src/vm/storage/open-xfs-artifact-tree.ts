import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export async function openXfsArtifactTree(
  resolveDirectory: () => string,
  resolveBaseDisk: (() => string) | undefined,
  cloneFile: (source: string, target: string) => Promise<void>,
): Promise<string> {
  const directory = resolveDirectory();

  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });

  if (resolveBaseDisk !== undefined) {
    await cloneFile(resolveBaseDisk(), join(directory, 'rootfs.ext4'));
  }

  return directory;
}
