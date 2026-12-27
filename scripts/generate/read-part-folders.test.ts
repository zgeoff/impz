import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readPartFolders } from './read-part-folders';

function setupTest() {
  const source = mkdtempSync(join(tmpdir(), 'part-discovery-'));

  onTestFinished(() => {
    rmSync(source, { recursive: true, force: true });
  });

  const declare = (folder: string) => {
    const path = join(source, folder, 'public.ts');

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};\n');
  };

  return { source, declare };
}

test('it accepts a core with neither features nor services', () => {
  const ctx = setupTest();

  expect(readPartFolders(ctx.source)).toStrictEqual({});
});

test('it discovers names across both trees in folder name order', () => {
  const ctx = setupTest();

  ctx.declare('features/zones');
  ctx.declare('services/addresses');
  ctx.declare('features/minutes');

  expect(Object.entries(readPartFolders(ctx.source))).toStrictEqual([
    ['addresses', 'services'],
    ['minutes', 'features'],
    ['zones', 'features'],
  ]);
});

test('it rejects a duplicate name across services and features', () => {
  const ctx = setupTest();

  ctx.declare('services/notes');
  ctx.declare('features/notes');

  expect(() => readPartFolders(ctx.source)).toThrow('Duplicate part name: notes');
});

test.each(['services', 'features'])('it refuses a %s folder without a declaration', (tree) => {
  const ctx = setupTest();

  mkdirSync(join(ctx.source, tree, 'notes'), { recursive: true });

  expect(() => readPartFolders(ctx.source)).toThrow(`Missing ${tree}/notes/public.ts`);
});

test('it rejects a declaration outside its own folder', () => {
  const ctx = setupTest();

  ctx.declare('features/basket');

  mkdirSync(join(ctx.source, 'features/count'));
  symlinkSync('../basket/public.ts', join(ctx.source, 'features/count/public.ts'));

  expect(() => readPartFolders(ctx.source)).toThrow('Missing features/count/public.ts');
});

test('it excludes the existing move readers until the feature declares its public surface', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.source, 'features/moves'), { recursive: true });
  writeFileSync(join(ctx.source, 'features/moves/move-header.ts'), 'export {};\n');

  expect(readPartFolders(ctx.source)).toStrictEqual({});
});

test('it refuses a new file beside the legacy move readers without a declaration', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.source, 'features/moves/sets'), { recursive: true });
  writeFileSync(join(ctx.source, 'features/moves/sets/extra.ts'), 'export {};\n');

  expect(() => readPartFolders(ctx.source)).toThrow('Missing features/moves/public.ts');
});

test('it counts moves once it has a public declaration', () => {
  const ctx = setupTest();

  ctx.declare('features/moves');

  expect(readPartFolders(ctx.source)).toStrictEqual({ moves: 'features' });
});
