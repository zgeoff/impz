import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateParts } from './generate-parts';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'imp-parts-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const output = join(root, 'output');

  const readGenerated = (directory = output) =>
    readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .filter(
        (path) => path.startsWith('impd/generated-parts/') || path.endsWith('/generated-tables.ts'),
      )
      .toSorted()
      .map((file) => [file, readFileSync(join(directory, file), 'utf8')]);

  return { source: join(root, 'src'), output, readGenerated };
}

test('it reproduces every committed registration input byte for byte in an empty folder', async () => {
  const ctx = setupTest();
  const source = join(import.meta.dir, '../../services/daemon/src');

  await generateParts(source, ctx.output);

  expect(ctx.readGenerated(source)).toStrictEqual(ctx.readGenerated());
});

test('it checks for a declared feature design even when generated files are current', async () => {
  const ctx = setupTest();
  const design = join(ctx.source, 'features/alarms/DESIGN.md');

  await Bun.write(join(ctx.source, 'features/alarms/public.ts'), 'export {};\n');
  await Bun.write(design, '# Alarms\n');

  await generateParts(ctx.source, ctx.output);
  await generateParts(ctx.source, ctx.output, 'check');

  rmSync(design);

  await expect(generateParts(ctx.source, ctx.output, 'check')).rejects.toThrow(
    'Missing features/alarms/DESIGN.md',
  );
});

test('it removes a retired folder from the inventory without reading the registration list', async () => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'services/costs/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/alarms/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/alarms/DESIGN.md'), '# Alarms\n');

  await generateParts(ctx.source, ctx.output);

  rmSync(join(ctx.source, 'features/alarms'), { recursive: true });

  await generateParts(ctx.source, ctx.output);

  const inventory = readFileSync(join(ctx.output, 'impd/generated-parts/folders.json'), 'utf8');

  expect(JSON.parse(inventory)).toStrictEqual({ costs: 'services' });
});

test('it derives the owner, the logical rows and the physical columns from one declaration', async () => {
  const ctx = setupTest();
  const folder = join(ctx.source, 'features/fruit');

  await Bun.write(join(folder, 'public.ts'), 'export {};\n');
  await Bun.write(join(folder, 'DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(folder, 'tables.json'),
    JSON.stringify([
      { name: 'apples', rule: 'stays', columns: { impID: 'imp_id', pickedAtMs: 'picked_at' } },
      { name: 'crates', rule: true, columns: { id: 'id' } },
    ]),
  );

  await generateParts(ctx.source, ctx.output);

  expect(ctx.readGenerated()).toStrictEqual([
    [
      'features/fruit/generated-tables.ts',
      expect.stringMatching(
        /feature: 'fruit'[\s\S]*crates: true[\s\S]*apples: 'stays'[\s\S]*own: TableRows<[\s\S]*crates:[\s\S]*perImp: TableRows<[\s\S]*apples:[\s\S]*pickedAtMs: 'picked_at'/u,
      ),
    ],
    ['impd/generated-parts/folders.json', '{\n  "fruit": "features"\n}\n'],
    [
      'impd/generated-parts/part-columns.ts',
      expect.stringMatching(
        /apples:[\s\S]*impID: 'imp_id'[\s\S]*pickedAtMs: 'picked_at'[\s\S]*apples: \{ feature: 'fruit', rule: 'stays' \}[\s\S]*crates: \{ feature: 'fruit', rule: true \}/u,
      ),
    ],
  ]);
});

test('it removes obsolete row types when a part stops storing rows', async () => {
  const ctx = setupTest();
  const folder = join(ctx.source, 'features/fruit');

  await Bun.write(join(folder, 'public.ts'), 'export {};\n');
  await Bun.write(join(folder, 'DESIGN.md'), '# Fruit\n');

  await Bun.write(
    join(folder, 'tables.json'),
    '[{"name":"bins","rule":true,"columns":{"id":"id"}}]',
  );

  await generateParts(ctx.source, ctx.output);

  rmSync(join(folder, 'tables.json'));

  await generateParts(ctx.source, ctx.output);

  expect(existsSync(join(ctx.output, 'features/fruit/generated-tables.ts'))).toBeFalse();
});

test('it refuses competing declarations before writing either table owner', async () => {
  const ctx = setupTest();
  const tables = '[{"name":"bins","rule":true,"columns":{"id":"id"}}]';

  await Bun.write(join(ctx.source, 'features/birds/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/birds/DESIGN.md'), '# Birds\n');
  await Bun.write(join(ctx.source, 'features/birds/tables.json'), tables);
  await Bun.write(join(ctx.source, 'services/feed/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'services/feed/tables.json'), tables);

  await expect(generateParts(ctx.source, ctx.output)).rejects.toThrow('Duplicate table: bins');
});

test.each([
  { rule: 'stays', columns: { id: 'id' }, reason: 'Missing impID' },
  { rule: 'outlives', columns: { id: 'id' }, reason: 'Invalid rule' },
  { rule: true, columns: { impID: 'imp_id' }, reason: 'Invalid rule' },
  { rule: true, columns: { name: 'id', identity: 'id' }, reason: 'Invalid columns' },
])('it rejects an invalid table with $reason', async (row) => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'features/trees/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/trees/DESIGN.md'), '# Trees\n');

  await Bun.write(
    join(ctx.source, 'features/trees/tables.json'),
    JSON.stringify([{ name: 'bins', rule: row.rule, columns: row.columns }]),
  );

  await expect(generateParts(ctx.source, ctx.output)).rejects.toThrow(row.reason);
});

test.each([
  {
    empty: 'own',
    declaration: "{ feature: 'grain', own: {}, perImp: { sacks: 'stays' } }",
    fields: [
      '  readonly own: object;',
      "  readonly perImp: TableRows<{ sacks: { impID: 'imp_id' } }>;",
    ],
    table: { name: 'sacks', rule: 'stays', columns: { impID: 'imp_id' } },
  },
  {
    empty: 'perImp',
    declaration: "{ feature: 'grain', own: { bins: true }, perImp: {} }",
    fields: ["  readonly own: TableRows<{ bins: { id: 'id' } }>;", '  readonly perImp: object;'],
    table: { name: 'bins', rule: true, columns: { id: 'id' } },
  },
])('it gives no row keys to the empty $empty group and maps the other group', async (row) => {
  const ctx = setupTest();

  await Bun.write(join(ctx.source, 'features/grain/public.ts'), 'export {};\n');
  await Bun.write(join(ctx.source, 'features/grain/DESIGN.md'), '# Grain\n');
  await Bun.write(join(ctx.source, 'features/grain/tables.json'), JSON.stringify([row.table]));

  await generateParts(ctx.source, ctx.output);

  const rows = readFileSync(join(ctx.output, 'features/grain/generated-tables.ts'), 'utf8');

  expect(rows).toStrictEqual(
    [
      "import type { TableRows } from '../../core/tables/tables';",
      '',
      `export const GENERATED_TABLES = ${row.declaration} as const;`,
      '',
      'export interface Rows {',
      ...row.fields,
      '}',
      '',
    ].join('\n'),
  );
});

test.each(['check', 'write'] as const)(
  'it refuses an unexpected inventory file in %s mode without deleting it',
  async (mode) => {
    const ctx = setupTest();
    const path = join(ctx.output, 'impd/generated-parts/retired.ts');

    await Bun.write(path, 'export {};\n');

    await expect(generateParts(ctx.source, ctx.output, mode)).rejects.toThrow('retired.ts');

    expect(ctx.readGenerated()).toStrictEqual([
      ['impd/generated-parts/retired.ts', 'export {};\n'],
    ]);
  },
);

test.each(['services', 'features'])(
  'it refuses to drop a declared part in %s when a startup reader appears',
  async (tree) => {
    const ctx = setupTest();

    await Bun.write(join(ctx.source, tree, 'notes/public.ts'), 'export {};');
    await Bun.write(join(ctx.source, tree, 'notes/read-value.ts'), 'export {};');

    await expect(generateParts(ctx.source, ctx.output)).rejects.toThrow('notes/read-value.ts');
  },
);
