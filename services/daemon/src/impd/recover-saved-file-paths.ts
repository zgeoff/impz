import { readdir, readlink, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readOptionalText } from '@zgeoff/std';
import type { CommandRunner } from '../platform/process/command-runner';
import { runChecked } from '../platform/process/run-checked';

export async function recoverSavedFilePaths(dataDir: string, run: CommandRunner): Promise<void> {
  const root = resolve(dataDir, 'saved-file-reads');

  const views = await readViews(root);

  for (const view of views) {
    if (!view.isDirectory() || !view.name.startsWith('read-')) {
      continue;
    }

    const directory = join(root, view.name);

    for (const name of await readdir(directory)) {
      if (name === 'alias') {
        continue;
      }

      const target = join(directory, name);

      const result = await run(['mountpoint', '-q', '--', target], {});

      if (result.exitCode === 0) {
        await runChecked(['umount', target], {}, run);
      } else if (result.exitCode !== 32) {
        throw new Error(`Could not check the saved-file mount ${target}: ${result.stderr}`);
      }
    }

    const alias = await readOptionalText(join(directory, 'alias'));

    if (alias !== undefined) {
      await removeAlias(alias, directory);
    }

    await rm(directory, { recursive: true, force: true });
  }
}

async function readViews(root: string) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

async function removeAlias(alias: string, directory: string): Promise<void> {
  let target: string;

  try {
    target = await readlink(alias);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'EINVAL')
    ) {
      return;
    }

    throw error;
  }

  if (target === directory) {
    await rm(alias, { force: true });
  }
}
