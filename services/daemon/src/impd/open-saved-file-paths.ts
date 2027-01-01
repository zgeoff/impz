import { mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runChecked } from '@impz/shared/commands/run-checked';
import type { FilePaths } from '../core/files/types';
import type { CommandRunner } from '../platform/process/command-runner';

interface ReadDeps {
  readonly dataDir: string;
  readonly run: CommandRunner;
}

export async function openSavedFilePaths(
  paths: Readonly<FilePaths>,
  key: string,
  folder: string | undefined,
  deps: Readonly<ReadDeps>,
) {
  const root = resolve(deps.dataDir, 'saved-file-reads');

  await mkdir(root, { recursive: true });

  const view = await mkdtemp(join(root, 'read-'));

  const alias = folder === undefined ? null : resolve(folder, encodeURIComponent(key));

  const mounted = new Set<string>();

  let hasAlias = false;

  const bind = async (source: string, name: string, isDirectory: boolean): Promise<void> => {
    const target = join(view, name);

    if (isDirectory) {
      await mkdir(target);
    } else {
      const file = await open(target, 'wx');

      await file.close();
    }

    await runChecked(['mount', '--bind', source, target], {}, deps.run);

    mounted.add(target);

    await runChecked(['mount', '-o', 'remount,bind,ro,nosuid,nodev', target], {}, deps.run);
  };

  const close = async (): Promise<void> => {
    for (const target of mounted) {
      await runChecked(['umount', target], {}, deps.run);

      mounted.delete(target);
    }

    if (hasAlias && alias !== null) {
      await rm(alias, { force: true });

      hasAlias = false;
    }

    await rm(view, { recursive: true, force: true });
  };

  try {
    await bind(paths.disk, 'disk', false);

    if (paths.memory !== null) {
      await bind(paths.memory, 'memory', true);
    }

    if (paths.systemDrive !== null) {
      await bind(paths.systemDrive, 'system-drive', false);
    }

    if (alias !== null) {
      await writeFile(join(view, 'alias'), alias, { flag: 'wx' });
      await symlink(view, alias);

      hasAlias = true;
    }

    const directory = alias ?? view;

    return {
      paths: {
        disk: join(directory, 'disk'),
        memory: paths.memory === null ? null : join(directory, 'memory'),
        systemDrive: paths.systemDrive === null ? null : join(directory, 'system-drive'),
      },
      close,
    };
  } catch (error) {
    await close();

    throw error;
  }
}
