import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecked } from '../../platform/process/run-command';
import { buildTarArchive } from './build-tar-archive';

test('#buildTarArchive writes a tar that GNU tar lists with each entry owner, mode and size', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'build-tar-archive-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'a.tar');

  await writeFile(
    path,
    buildTarArchive([
      { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
      {
        name: 'etc/tool',
        type: 'file',
        mode: 0o4750,
        uid: 1000,
        gid: 1001,
        content: 'hello\n',
        xattrs: { 'security.capability': new Uint8Array([1, 2, 3]) },
      },
    ]),
  );

  const listing = await runChecked(['tar', '-tvv', '--numeric-owner', '-f', path]);

  expect(listing.split('\n').map((line) => line.split(/\s+/v).slice(0, 3).join(' '))).toStrictEqual(
    ['drwxr-xr-x 0/0 0', '-rwsr-x--- 1000/1001 6', ''],
  );
});

test('#buildTarArchive writes a symlink target longer than 100 bytes that GNU tar reads whole', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'build-tar-archive-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'a.tar');

  await writeFile(
    path,
    buildTarArchive([
      { name: 'far', type: 'symlink', mode: 0o777, uid: 0, gid: 0, linkName: 'a'.repeat(300) },
    ]),
  );

  const listing = await runChecked(['tar', '-tvv', '--numeric-owner', '-f', path]);

  expect(listing.trim().endsWith(`far -> ${'a'.repeat(300)}`)).toBeTrue();
});
