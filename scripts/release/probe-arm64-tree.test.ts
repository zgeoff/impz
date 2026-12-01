import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeArm64Tree } from './probe-arm64-tree';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-probe-arm64-tree-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'kernel'));

  return { directoryPath: directory };
}

test('#probeArm64Tree finds a tree that holds the arm64 kernel config', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directoryPath, 'kernel', 'config-base-arm64'), '');

  expect(probeArm64Tree(ctx.directoryPath)).toBeTrue();
});

test('#probeArm64Tree finds no arm64 guest in a tree without the arm64 kernel config', () => {
  const ctx = setupTest();

  expect(probeArm64Tree(ctx.directoryPath)).toBeFalse();
});
