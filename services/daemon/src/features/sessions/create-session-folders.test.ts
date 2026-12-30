import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { createSessionFolders } from './create-session-folders';

function setupTest() {
  const root = createTempDir('imp-session-folders-');

  return { root: root.path, folders: createSessionFolders(root.path) };
}

test('it keeps legacy output accessible through adoption, rollback, and readoption', () => {
  const ctx = setupTest();
  const legacy = join(ctx.root, 'legacy');
  const identity = 'a'.repeat(32);

  mkdirSync(legacy);
  writeFileSync(join(legacy, '.session-folder'), identity);
  writeFileSync(join(legacy, 'output'), 'counted');

  ctx.folders.adopt(legacy, identity);

  const folder = ctx.folders.locateFolder(identity);

  expect(readFileSync(join(folder, 'output'), 'utf8')).toBe('counted');
  expect(readFileSync(join(legacy, 'output'), 'utf8')).toBe('counted');

  writeFileSync(join(legacy, 'output'), 'written by the old daemon');

  const adopted = ctx.folders.adopt(legacy, 'b'.repeat(32));

  expect(adopted).toBe(identity);

  ctx.folders.removeOrphans(ctx.folders.listFolders(), new Set([identity]));

  expect(readFileSync(join(folder, 'output'), 'utf8')).toBe('written by the old daemon');
});

test('it refuses to adopt a directory whose marker names another imp’s folder', () => {
  const ctx = setupTest();
  const legacy = join(ctx.root, 'legacy');
  const other = join(ctx.root, 'other');

  mkdirSync(legacy);
  mkdirSync(other);

  ctx.folders.adopt(other, 'a'.repeat(32));

  writeFileSync(join(legacy, '.session-folder'), 'a'.repeat(32));

  expect(() => {
    ctx.folders.adopt(legacy, 'b'.repeat(32));
  }).toThrow(/belongs to another imp/u);

  expect(ctx.folders.listFolders()).toStrictEqual(['a'.repeat(32)]);
});

test('it keeps a new log through a database restore while its imp directory survives', () => {
  const ctx = setupTest();
  const imp = join(ctx.root, 'imp');
  const identity = 'a'.repeat(32);
  const alias = ctx.folders.locateFolder(identity);

  mkdirSync(imp);

  ctx.folders.prepareFolder(imp, identity);

  writeFileSync(join(alias, 'output'), 'new log');

  ctx.folders.removeOrphans(ctx.folders.listFolders(), new Set());

  expect(readFileSync(join(alias, 'output'), 'utf8')).toBe('new log');

  rmSync(imp, { recursive: true });

  ctx.folders.removeOrphans(ctx.folders.listFolders(), new Set());

  expect(ctx.folders.listFolders()).toStrictEqual([]);
});
