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

  const declare = (folder: string, file = 'public.ts', content = 'export {};\n') => {
    const path = join(source, folder, file);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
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
  ctx.declare('features/zones', 'DESIGN.md', '# Zones\n');
  ctx.declare('services/addresses');
  ctx.declare('features/minutes');
  ctx.declare('features/minutes', 'DESIGN.md', '# Minutes\n');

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
  ctx.declare('features/notes', 'DESIGN.md', '# Notes\n');

  expect(() => readPartFolders(ctx.source)).toThrow('Duplicate part name: notes');
});

test.each(['services', 'features'])('it refuses a %s folder without a declaration', (tree) => {
  const ctx = setupTest();

  mkdirSync(join(ctx.source, tree, 'notes'), { recursive: true });

  expect(() => readPartFolders(ctx.source)).toThrow(`Missing ${tree}/notes/public.ts`);
});

test.each(['notes', 'moves', 'forks'])(
  'it refuses declared feature %s without DESIGN.md',
  (name) => {
    const ctx = setupTest();

    ctx.declare(`features/${name}`);

    expect(() => readPartFolders(ctx.source)).toThrow(`Missing features/${name}/DESIGN.md`);
  },
);

test('it rejects a declaration outside its own folder', () => {
  const ctx = setupTest();

  ctx.declare('features/basket');
  ctx.declare('features/basket', 'DESIGN.md', '# Basket\n');

  mkdirSync(join(ctx.source, 'features/count'));
  symlinkSync('../basket/public.ts', join(ctx.source, 'features/count/public.ts'));

  expect(() => readPartFolders(ctx.source)).toThrow('Missing features/count/public.ts');
});

test('it excludes the move readers and trust files until the feature declares its public surface', () => {
  const ctx = setupTest();

  ctx.declare('features/moves', 'move-header.ts');
  ctx.declare('features/moves/sets', 'oci-index-schema.ts');
  ctx.declare('features/moves/trust', 'load-or-create-host-key.ts');
  ctx.declare('features/moves/trust', 'load-or-create-host-key.test.ts');

  expect(readPartFolders(ctx.source)).toStrictEqual({});
});

test.each(['sets/extra.ts', 'trust/extra.ts', 'trust/nested/load-or-create-host-key.ts'])(
  'it refuses an undeclared move feature with an unexpected file at %s',
  (file) => {
    const ctx = setupTest();

    ctx.declare('features/moves', 'move-header.ts');
    ctx.declare('features/moves', file);

    expect(() => readPartFolders(ctx.source)).toThrow('Missing features/moves/public.ts');
  },
);

test('it excludes the disk fork files until the feature declares its public surface', () => {
  const ctx = setupTest();

  ctx.declare('features/forks', 'create-disk-fork.ts');
  ctx.declare('features/forks', 'types.ts');

  expect(readPartFolders(ctx.source)).toStrictEqual({});
});

test('it refuses an undeclared fork feature with an unexpected file', () => {
  const ctx = setupTest();

  ctx.declare('features/forks', 'create-disk-fork.ts');
  ctx.declare('features/forks', 'extra.ts');

  expect(() => readPartFolders(ctx.source)).toThrow('Missing features/forks/public.ts');
});

test('it counts moves once it has a public declaration', () => {
  const ctx = setupTest();

  ctx.declare('features/moves');
  ctx.declare('features/moves', 'DESIGN.md', '# Moves\n');

  expect(readPartFolders(ctx.source)).toStrictEqual({ moves: 'features' });
});

test('it leaves a service that supplies a startup value out of the list of parts', () => {
  const ctx = setupTest();

  ctx.declare('services/region', 'read-value.ts');
  ctx.declare('features/notes');
  ctx.declare('features/notes', 'DESIGN.md', '# Notes\n');

  expect(readPartFolders(ctx.source)).toStrictEqual({ notes: 'features' });
});

test('it rejects a startup value in a feature', () => {
  const ctx = setupTest();

  ctx.declare('features/notes', 'read-value.ts');

  expect(() => readPartFolders(ctx.source)).toThrow('features/notes/read-value.ts');
});

test.each(['public.ts', 'tables.json'])('it rejects %s beside a startup value', (file) => {
  const ctx = setupTest();

  ctx.declare('services/region', 'read-value.ts');
  ctx.declare('services/region', file);

  expect(() => readPartFolders(ctx.source)).toThrow('services/region');
});

test('it rejects a startup value declared outside its own folder', () => {
  const ctx = setupTest();

  ctx.declare('services/notes');

  mkdirSync(join(ctx.source, 'services/region'));
  symlinkSync('../notes/public.ts', join(ctx.source, 'services/region/read-value.ts'));

  expect(() => readPartFolders(ctx.source)).toThrow('services/region');
});

test('it refuses to hide a declared feature behind a service with the same name', () => {
  const ctx = setupTest();

  ctx.declare('features/notes');
  ctx.declare('features/notes', 'DESIGN.md', '# Notes\n');
  ctx.declare('services/notes', 'read-value.ts');

  expect(() => readPartFolders(ctx.source)).toThrow('Duplicate part name: notes');
});
