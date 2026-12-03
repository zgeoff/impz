import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createFilesTar(
  directory: string,
  files: Readonly<Record<string, string>>,
): Uint8Array {
  const tree = mkdtempSync(join(directory, 'tree-'));

  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(tree, name), content);
    }

    const tar = Bun.spawnSync(['tar', '-C', tree, '-c', ...Object.keys(files)]);

    if (tar.exitCode !== 0) {
      throw new Error(`tar exited ${String(tar.exitCode)}: ${tar.stderr.toString().trim()}`);
    }

    return tar.stdout;
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}
