import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { runChecked } from '../../../platform/process/run-checked';

// mke2fs fails on an entry whose parent directory comes later in the archive, or never. This puts
// an entry for each missing directory in front of the archive; a later entry of the same name still
// sets its owner and mode. The names are bytes, one character each.
export async function writeImplicitDirectories(
  tarPath: string,
  names: readonly string[],
  run: CommandRunner,
): Promise<void> {
  if (names.length === 0) {
    return;
  }

  const work = join(dirname(tarPath), 'implicit-directories');
  const prefix = join(work, 'prefix.tar');
  const staging = join(work, 'tree');
  const list = join(work, 'names');

  rmSync(work, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });

  try {
    for (const name of names) {
      mkdirSync(Buffer.concat([Buffer.from(`${staging}/`), Buffer.from(name, 'latin1')]), {
        recursive: true,
      });
    }

    writeFileSync(list, Buffer.from(names.map((name) => `${name}\0`).join(''), 'latin1'));

    await runChecked(
      [
        'tar',
        '--create',
        '--file',
        prefix,
        '--directory',
        staging,
        '--no-recursion',
        '--null',
        '--files-from',
        list,
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '--mode=u=rwx,go=rx',
      ],
      {},
      run,
    );

    await runChecked(['tar', '--concatenate', '--file', prefix, tarPath], {}, run);

    renameSync(prefix, tarPath);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
