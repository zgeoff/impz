import { onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuleTester } from 'oxlint/plugins-dev';
import plugin from './impz-lint.js';

function setupTest() {
  const tester = new RuleTester();

  const runRule = (name: keyof typeof plugin.rules, cases: RuleTester.TestCases) => {
    const rule = plugin.rules[name];

    tester.run(name, { create: rule.create, meta: { messages: rule.meta.messages } }, cases);
  };

  const directory = mkdtempSync(join(tmpdir(), 'imp-platform-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const platform = join(directory, 'services/daemon/src/platform/db');

  mkdirSync(platform, { recursive: true });

  writeFileSync(
    join(platform, 'db.ts'),
    'export interface DB {\n  kysely_migration: string;\n  parcels: string;\n}\n',
  );

  return { runRule, platform };
}

test.each([
  { kind: 'literal', code: "export const ask = { by: 'impd' };" },
  { kind: 'static template', code: 'export const ask = { by: `impd` };' },
])('#routeCaller refuses a $kind naming impd as the caller', (row) => {
  const ctx = setupTest();

  ctx.runRule('route-caller', {
    valid: [],
    invalid: [
      { code: row.code, errors: ['Use the request caller’s access check for imp writes.'] },
    ],
  });
});

test.each([
  { kind: 'another caller', code: "export const ask = { by: 'reader' };" },
  { kind: 'a computed caller', code: `export const ask = { by: \`impd\${suffix}\` };` },
])('#routeCaller allows $kind', (row) => {
  const ctx = setupTest();

  ctx.runRule('route-caller', { valid: [row.code], invalid: [] });
});

test.each([
  {
    title: 'a type of an imp',
    source: 'export interface ImpRule {\n  readonly isAwake: boolean;\n}\n',
    named: 'ImpRule',
  },
  {
    title: "a part's word in a constant",
    source: 'export const MAX_CHECKPOINTS = 3;\n',
    named: 'MAX_CHECKPOINTS',
  },
  {
    title: "a part's table in a query",
    source: "export const read = (db) => db.selectFrom('parcels as wide');\n",
    named: 'the table parcels',
  },
  {
    title: "a part's table in raw SQL",
    source: 'export const read = (sql) => sql`SELECT name FROM parcels WHERE id = 3`;\n',
    named: 'the table parcels',
  },
  {
    title: "a column type of a part's table",
    source: "import type { DB } from './db';\n\nexport type Row = DB['parcels'];\n",
    named: 'the table parcels',
  },
  {
    title: "a part's table among those of a query type",
    source:
      "import type { DB } from './db';\n\nexport type Rows = Pick<DB, 'kysely_migration' | 'parcels'>;\n",
    named: 'the table parcels',
  },
  {
    title: "a part's table in the text of a query",
    source: "export const read = (db) => db.query('select name from parcels');\n",
    named: 'the table parcels',
  },
  {
    title: 'a type of a guest whose name starts like its arch',
    source: 'export type GuestArchive = string;\n',
    named: 'GuestArchive',
  },
  {
    title: "a part's plural acronym",
    source: 'export type VMs = readonly string[];\n',
    named: 'VMs',
  },
  {
    title: 'a type of an imp whose name starts like the database',
    source: 'export type ImpTransactionRule = string;\n',
    named: 'ImpTransactionRule',
  },
  {
    title: 'a quoted key naming a part',
    source: "export const record = { 'grant_count': 2 };",
    named: 'grant_count',
  },
  {
    title: 'a table inside a query array',
    source: "export const read = (db) => db.selectFrom(['parcels']);",
    named: 'the table parcels',
  },
  {
    title: 'the kind of an operation on an imp',
    source: "export const RESIZE_KIND = 'imp.resize';\n",
    named: 'imp.resize',
  },
  {
    title: "the kind of a part's operation, written with a hyphen",
    source: "export const SWEEP_KIND = 'artifact-sweep';\n",
    named: 'artifact-sweep',
  },
  {
    title: 'a key that is the kind of an operation, once',
    source: "export const LIMITS = { 'imp.resize': 2 };\n",
    named: 'imp.resize',
  },
  {
    title: 'a hint to run a command on an imp',
    source: "export const HINT = 'run impz sleep first';\n",
    named: 'the command impz sleep',
  },
  {
    title: 'a hint in a template to run a command on an imp',
    source: `export const hint = (name) => \`run impz sleep \${name} first\`;\n`,
    named: 'the command impz sleep',
  },
])('#platformNames refuses $title', (row) => {
  const ctx = setupTest();

  ctx.runRule('platform-names', {
    valid: [],
    invalid: [
      {
        filename: join(ctx.platform, 'probe.ts'),
        code: row.source,
        errors: [{ messageId: 'name', data: { name: row.named } }],
      },
    ],
  });
});

test('#platformNames refuses a filename naming an imp', () => {
  const ctx = setupTest();

  ctx.runRule('platform-names', {
    valid: [],
    invalid: [
      {
        filename: join(ctx.platform, 'wake-imp.ts'),
        code: 'export const limit = 3;',
        errors: [{ messageId: 'name', data: { name: 'db/wake-imp.ts' } }],
      },
    ],
  });
});

test('#platformNames refuses a JSON file, whose names it can’t read', () => {
  const ctx = setupTest();

  ctx.runRule('platform-names', {
    valid: [],
    invalid: [
      {
        filename: join(ctx.platform, 'probe.ts'),
        code: "import limits from './limits.json' with { type: 'json' };\n",
        errors: [{ messageId: 'json' }],
      },
    ],
  });
});

test('#platformNames allows the database, a migrator table and the guest architecture', () => {
  const ctx = setupTest();

  ctx.runRule('platform-names', {
    valid: [
      {
        filename: join(ctx.platform, 'probe.ts'),
        code: "import type { ImpQueries } from './open-database';\n\nexport const read = (db: ImpQueries) => db.selectFrom('kysely_migration');\n\nexport const guestArch = Buffer.from('parcels');\nexport const title = 'an answer from parcels';\n\nexport const text = (parts: TemplateStringsArray) => parts;\n",
      },
    ],
    invalid: [],
  });
});
