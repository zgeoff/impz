import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import * as z from 'zod';

const NameSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/u);
const RuleSchema = z.union([z.literal(true), z.enum(['right', 'part', 'stays', 'outlives'])]);

const TablesSchema = z
  .array(
    z.strictObject({
      name: NameSchema,
      rule: RuleSchema,
      columns: z.record(NameSchema, NameSchema),
    }),
  )
  .nonempty();

export function readPartTables(source: string, folders: Readonly<Record<string, string>>) {
  const owners = new Map<string, { feature: string; rule: z.infer<typeof RuleSchema> }>();
  const columns = new Map<string, Record<string, string>>();
  const modules = new Map<string, string | null>();

  for (const [feature, tree] of Object.entries(folders)) {
    const folder = join(tree, feature);
    const path = join(source, folder, 'tables.json');
    const info = lstatSync(path, { throwIfNoEntry: false });

    if (!info) {
      modules.set(folder, null);
      continue;
    }

    invariant(info.isFile(), 'Expected a table declaration file.');

    const declarations = TablesSchema.parse(JSON.parse(readFileSync(path, 'utf8')));

    const own = new Map<string, true | 'outlives'>();
    const perImp = new Map<string, 'right' | 'part' | 'stays'>();

    const right: string[] = [];

    for (const table of declarations) {
      const name = table.name;

      invariant(!owners.has(name), `Duplicate table: ${name}`);

      owners.set(name, { feature, rule: table.rule });
      columns.set(name, table.columns);

      const values = Object.values(table.columns);

      invariant(
        values.length > 0 && new Set(values).size === values.length,
        `Invalid columns: ${name}`,
      );

      const rule = table.rule;

      if (rule === true || rule === 'outlives') {
        invariant(
          Object.hasOwn(table.columns, 'impID') === (rule === 'outlives'),
          `Invalid rule: ${name}`,
        );

        own.set(name, rule);
      } else {
        invariant(Object.hasOwn(table.columns, 'impID'), `Missing impID: ${name}`);

        perImp.set(name, rule);

        if (rule === 'right') {
          right.push(JSON.stringify(name));
        }
      }
    }

    const renderRows = (names: Iterable<string>) => {
      const entries = Array.from(names, (name) => [name, columns.get(name)]);

      return entries.length === 0
        ? 'Record<never, never>'
        : JSON.stringify(Object.fromEntries(entries));
    };

    modules.set(
      folder,
      [
        "import type { TableRows } from '../../core/tables/tables';",
        '',
        `export const GENERATED_TABLES = ${JSON.stringify({
          feature,
          own: Object.fromEntries(own),
          perImp: Object.fromEntries(perImp),
        })} as const;`,
        '',
        'export interface Rows {',
        `readonly own: TableRows<${renderRows(own.keys())}>;`,
        `readonly perImp: TableRows<${renderRows(perImp.keys())}>;`,
        '}',
        ...(right.length > 0 ? ['', `export type Right = ${right.join('|')};`] : []),
      ].join('\n'),
    );
  }

  return {
    modules,
    inventory: [
      `export const PART_COLUMNS = ${JSON.stringify(Object.fromEntries(columns))} as const;`,
      `export const TABLE_OWNERS = ${JSON.stringify(Object.fromEntries(owners))} as const;`,
    ].join('\n\n'),
  };
}
