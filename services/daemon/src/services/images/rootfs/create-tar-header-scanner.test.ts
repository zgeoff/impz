import { expect, onTestFinished, test } from 'bun:test';
import {
  closeSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import type { TarArchiveEntry } from '@impz/shared/test-utils/build-tar-archive';
import { createTarHeaderScanner } from './create-tar-header-scanner';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-header-scanner-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tarPath = join(directory, 'a.tar');

  const writeEntries = (entries: readonly TarArchiveEntry[]) => {
    writeFileSync(tarPath, buildTarArchive(entries));
  };

  // a file of 64 MiB with 3 bytes in each of three blocks, the rest holes
  const writeSparseFile = () => {
    const path = join(directory, 'sparse');
    const fd = openSync(path, 'w');

    ftruncateSync(fd, 64 * 1024 ** 2);

    for (const offset of [0, 4096 * 5 + 100, 40 * 1024 ** 2]) {
      writeSync(fd, new TextEncoder().encode('abc'), 0, 3, offset);
    }

    closeSync(fd);

    return path;
  };

  // the block that tar's `-R` gives the entry of a name
  const readEntryBlock = async (name: string) => {
    const listing = await runChecked(['tar', '-tvvR', '-f', tarPath], {}, runCommand);

    const block = new RegExp(`block (?<block>\\d+): .* ${name}$`, 'mv').exec(listing)?.groups?.[
      'block'
    ];

    return Number(block);
  };

  const scanTar = () => {
    const scanner = createTarHeaderScanner();

    scanner.add(readFileSync(tarPath));

    return scanner;
  };

  return { directory, tarPath, writeEntries, writeSparseFile, readEntryBlock, scanTar };
}

test('#createTarHeaderScanner finds the user attributes of the entry after a PAX header, and no other', async () => {
  const ctx = await setupTest();

  ctx.writeEntries([
    { name: 'plain', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x' },
    {
      name: 'note',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'y',
      xattrs: {
        'user.note': new Uint8Array([0x6b, 0x0a, 0x00, 0xff]),
        'security.capability': new Uint8Array([1, 2, 3]),
      },
    },
  ]);

  const scanner = ctx.scanTar();

  expect([scanner.findEntry(0), scanner.findEntry(2), scanner.findEntry(4)]).toStrictEqual([
    null,
    null,
    {
      attributes: [{ name: 'user.note', value: new Uint8Array([0x6b, 0x0a, 0x00, 0xff]) }],
      sparseBytes: null,
    },
  ]);
});

test('#createTarHeaderScanner finds the same attributes when the archive arrives a byte at a time', () => {
  const scanner = createTarHeaderScanner();

  const archive = buildTarArchive([
    {
      name: 'note',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'y',
      xattrs: { 'user.note': new TextEncoder().encode('kept') },
    },
  ]);

  for (const byte of archive) {
    scanner.add(new Uint8Array([byte]));
  }

  expect(scanner.findEntry(2)).toStrictEqual({
    attributes: [{ name: 'user.note', value: new TextEncoder().encode('kept') }],
    sparseBytes: null,
  });
});

test('#createTarHeaderScanner passes over a PAX header over 1 MiB and finds the entry after it', async () => {
  const ctx = await setupTest();

  ctx.writeEntries([
    {
      name: 'big',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'x',
      xattrs: { 'user.big': new Uint8Array(1_500_000) },
    },
    {
      name: 'second',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'y',
      xattrs: { 'user.second': new TextEncoder().encode('kept') },
    },
  ]);

  const scanner = ctx.scanTar();

  const bigBlock = await ctx.readEntryBlock('big');
  const secondBlock = await ctx.readEntryBlock('second');

  expect([scanner.findEntry(bigBlock), scanner.findEntry(secondBlock)]).toStrictEqual([
    null,
    {
      attributes: [{ name: 'user.second', value: new TextEncoder().encode('kept') }],
      sparseBytes: null,
    },
  ]);
});

test('#createTarHeaderScanner refuses an archive of more user attributes than its limit', () => {
  const scanner = createTarHeaderScanner({ attributeLimitBytes: 1024 ** 2 });

  const archive = buildTarArchive(
    Array.from({ length: 2 }, (_unused, index) => ({
      name: `f${String(index)}`,
      type: 'file' as const,
      mode: 0o644,
      uid: 0,
      gid: 0,
      xattrs: { 'user.value': new Uint8Array(600_000) },
    })),
  );

  expect(scanner.add(archive)).toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringMatching(/more than 1 MiB/v),
  });
});

test.each([
  { title: 'a PAX 1.0 map', args: ['--format=posix', '--sparse'] },
  { title: 'a PAX 0.1 map', args: ['--format=posix', '--sparse', '--sparse-version=0.1'] },
  { title: 'a PAX 0.0 map', args: ['--format=posix', '--sparse', '--sparse-version=0.0'] },
  { title: 'an old GNU map', args: ['--format=gnu', '--sparse'] },
])(
  '#createTarHeaderScanner finds the blocks of a sparse file from $title as du counts them',
  async (row) => {
    const ctx = await setupTest();

    const file = ctx.writeSparseFile();

    await runChecked(
      ['tar', ...row.args, '-cf', ctx.tarPath, '-C', ctx.directory, 'sparse'],
      {},
      runCommand,
    );

    const scanner = ctx.scanTar();

    const block = await ctx.readEntryBlock('sparse');
    const du = await runChecked(['du', '-s', '-B1', file], {}, runCommand);

    expect(scanner.findEntry(block)).toStrictEqual({
      attributes: [],
      sparseBytes: Number(du.split('\t')[0]),
    });
  },
);
