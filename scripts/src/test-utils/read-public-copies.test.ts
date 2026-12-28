import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { publicParts } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import { readPublicCopies } from './read-public-copies';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'contract-modules-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    source: join(import.meta.dir, '../../../services/daemon/src'),
    output: join(import.meta.dir, '../../../libs/api/src/generated'),
  };
}

test('it matches every public module to its source by path and bytes', () => {
  const ctx = setupTest();

  const paths = readdirSync(ctx.output, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => relative(ctx.output, file))
    .filter((name) => name.includes('/'));

  const copies = new Map(paths.map((name) => [name, readFileSync(join(ctx.output, name), 'utf8')]));

  expect(copies).toStrictEqual(readPublicCopies(ctx.source));
});

test('it exports the declaration from each copied module under the folder name', async () => {
  const ctx = setupTest();

  const paths = [...readPublicCopies(ctx.source).keys()].filter(
    (path) => path.endsWith('/public.ts') && path.split('/').length === 2,
  );

  const loaded = await Promise.all(
    paths.map(async (path) => {
      const module: unknown = await import(join(ctx.output, path));

      const key = path.split('/')[0] ?? '';
      const declarations: Readonly<Record<string, unknown>> = publicParts;

      return {
        name: key,
        same:
          isRecord(module) &&
          Object.hasOwn(module, 'PUBLIC') &&
          module['PUBLIC'] === declarations[key],
      };
    }),
  );

  expect(loaded.toSorted((left, right) => left.name.localeCompare(right.name))).toStrictEqual(
    Object.keys(publicParts)
      .toSorted()
      .map((name) => ({ name, same: true })),
  );
});

test('it includes a sibling referenced only by a nested type re-export', async () => {
  const ctx = setupTest();

  await Bun.write(
    join(ctx.root, 'services/notes/public.ts'),
    "export type {Token} from './inner';",
  );

  await Bun.write(
    join(ctx.root, 'services/notes/inner.ts'),
    "export type Token=import('./stamp').Stamp;",
  );

  await Bun.write(join(ctx.root, 'services/notes/stamp.ts'), 'export type Stamp=number;');

  expect([...readPublicCopies(ctx.root).keys()]).toStrictEqual([
    'notes/public.ts',
    'notes/inner.ts',
    'notes/stamp.ts',
  ]);
});

test.each(['services', 'features'])(
  'it refuses a startup value beside a public declaration in %s',
  async (tree) => {
    const ctx = setupTest();

    await Bun.write(join(ctx.root, tree, 'notes/public.ts'), 'export {};');
    await Bun.write(join(ctx.root, tree, 'notes/read-value.ts'), 'export {};');

    expect(() => readPublicCopies(ctx.root)).toThrow('notes/read-value.ts');
  },
);

test('it refuses a feature with the same name as a startup service', async () => {
  const ctx = setupTest();

  await Bun.write(join(ctx.root, 'services/notes/read-value.ts'), 'export {};');
  await Bun.write(join(ctx.root, 'features/notes/public.ts'), 'export {};');

  expect(() => readPublicCopies(ctx.root)).toThrow('Duplicate declaration in notes');
});

test('it refuses a service folder linked to a startup reader outside the tree', async () => {
  const ctx = setupTest();

  await Bun.write(join(ctx.root, 'outside/read-value.ts'), 'export {};');
  await Bun.write(join(ctx.root, 'services/notes/public.ts'), 'export {};');

  symlinkSync('../outside', join(ctx.root, 'services/region'));

  expect(() => readPublicCopies(ctx.root)).toThrow('Expected a part folder: services/region');
});
