import { readdir, readlink, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runChecked } from '@impz/shared/commands/run-checked';
import { readOptionalText, toSettledResult } from '@zgeoff/std';
import type { CommandRunner } from '../platform/process/command-runner';
import { getImpdLogger } from '../platform/process/get-impd-logger';

export async function recoverSavedFilePaths(dataDir: string, run: CommandRunner): Promise<void> {
  const root = resolve(dataDir, 'saved-file-reads');

  const found = await toSettledResult(readViews(root));

  if (found.status === 'rejected') {
    getImpdLogger('storage').warning('could not list saved-file views in {root}: {error}', {
      root,
      error: found.reason,
    });

    return;
  }

  for (const view of found.value) {
    const directory = join(root, view.name);

    const closed = await toSettledResult(closeView(directory, run));

    if (closed.status === 'rejected') {
      getImpdLogger('storage').warning('could not recover saved-file view {directory}: {error}', {
        directory,
        error: closed.reason,
      });
    }
  }
}

export async function probeSavedFileViews(dataDir: string): Promise<boolean> {
  const views = await toSettledResult(readViews(resolve(dataDir, 'saved-file-reads')));

  return views.status === 'rejected' || views.value.length > 0;
}

async function readViews(root: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true });

    return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith('read-'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

async function closeView(directory: string, run: CommandRunner): Promise<void> {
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
