import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { updateEnv } from '@zgeoff/testing';
import { readMke2fsTarFailure } from './read-mke2fs-tar-failure';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-mke2fs-probe-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const bin = join(directory, 'bin');

  mkdirSync(bin);

  // a mkfs.ext4 built without libarchive, as Debian's is until libarchive13t64 is installed
  const installMkfsWithoutLibarchive = () => {
    const script = join(bin, 'mkfs.ext4');

    writeFileSync(
      script,
      '#!/bin/sh\necho "mke2fs: you need libarchive to be able to process tarballs" >&2\nexit 1\n',
    );

    chmodSync(script, 0o755);
    updateEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
  };

  return { installMkfsWithoutLibarchive };
}

test('it finds no failure where mke2fs -d reads a tar', async () => {
  const failure = await readMke2fsTarFailure(runCommand);

  expect(failure).toBeNull();
});

test('it says mke2fs cannot read a tar, and how to fix it, without libarchive', async () => {
  const ctx = await setupTest();

  ctx.installMkfsWithoutLibarchive();

  const failure = await readMke2fsTarFailure(runCommand);

  expect(failure).toBe(
    'mke2fs -d cannot read a tar: mke2fs: you need libarchive to be able to process tarballs; imp needs an e2fsprogs 1.47.1 or later built with libarchive (the Debian package libarchive13t64 provides it)',
  );
});
