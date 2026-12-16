import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import { runChecked } from '../../../platform/process/run-checked';
import { writeImplicitDirectories } from './write-implicit-directories';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-implicit-directories-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tarPath = join(directory, 'root.tar');

  return { directory, tarPath };
}

test('#writeImplicitDirectories puts an entry for each name in front of the entries of the tar', async () => {
  const ctx = await setupTest();

  await writeFile(
    ctx.tarPath,
    buildTarArchive([
      { name: 'usr/lib/file', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x\n' },
    ]),
  );

  await writeImplicitDirectories(ctx.tarPath, ['usr', 'usr/lib'], runCommand);

  const names = await runChecked(['tar', '-tf', ctx.tarPath], {}, runCommand);

  expect(names).toBe('usr/\nusr/lib/\nusr/lib/file\n');
});

test('#writeImplicitDirectories gives an entry the owner root and the mode 0755', async () => {
  const ctx = await setupTest();

  await writeFile(
    ctx.tarPath,
    buildTarArchive([{ name: 'a/f', type: 'file', mode: 0o600, uid: 1000, gid: 1000 }]),
  );

  await writeImplicitDirectories(ctx.tarPath, ['a'], runCommand);

  const listing = await runChecked(
    ['tar', '-tvv', '--numeric-owner', '-f', ctx.tarPath],
    {},
    runCommand,
  );

  expect(listing.split('\n')[0]).toStartWith('drwxr-xr-x 0/0 ');
});

test('#writeImplicitDirectories keeps the bytes of a name that is not UTF-8', async () => {
  const ctx = await setupTest();

  // the name's byte 0xe9, one character of the latin1 form
  const name = 'café';

  await writeFile(
    ctx.tarPath,
    buildTarArchive([{ name: 'plain/f', type: 'file', mode: 0o644, uid: 0, gid: 0 }]),
  );

  await writeImplicitDirectories(ctx.tarPath, [name], runCommand);

  const names = await runChecked(
    ['tar', '-tf', ctx.tarPath],
    {
      env: { ...process.env, LC_ALL: 'C' },
    },
    runCommand,
  );

  expect(names).toStartWith('caf\\351/\n');
});

test('#writeImplicitDirectories leaves only the tar in its folder', async () => {
  const ctx = await setupTest();

  await writeFile(
    ctx.tarPath,
    buildTarArchive([{ name: 'a/f', type: 'file', mode: 0o644, uid: 0, gid: 0 }]),
  );

  await writeImplicitDirectories(ctx.tarPath, ['a'], runCommand);

  const entries = await readdir(ctx.directory);

  expect(entries).toStrictEqual(['root.tar']);
});

test('#writeImplicitDirectories leaves a tar alone when no directory is missing', async () => {
  const ctx = await setupTest();

  const bytes = buildTarArchive([{ name: 'f', type: 'file', mode: 0o644, uid: 0, gid: 0 }]);

  await writeFile(ctx.tarPath, bytes);
  await writeImplicitDirectories(ctx.tarPath, [], runCommand);

  const after = await Bun.file(ctx.tarPath).bytes();

  expect(after).toStrictEqual(Uint8Array.from(bytes));
});
