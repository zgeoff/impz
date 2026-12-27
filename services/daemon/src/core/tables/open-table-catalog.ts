import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../platform/db/open-database';
import { readTableLayout } from '../../platform/db/read-table-layout';
import type { CoreTable } from './tables';

type Rule = 'right' | 'part' | 'stays' | 'outlives' | true;

export type DeclaredOwners = Readonly<
  Record<string, { readonly feature: string; readonly rule: Rule }>
>;

export interface Table {
  readonly name: string;
  readonly columns: ReadonlyMap<string, string>;
  readonly key: readonly string[];
  readonly rule: Rule;
}

export type ColumnMaps = Readonly<Record<string, Readonly<Record<string, string>>>>;

const MIGRATION_TABLES = new Set([
  'kysely_migration',
  'kysely_migration_lock',
  'kysely_migration_durable',
  'kysely_migration_durable_lock',
]);

const CORE: Record<CoreTable, true> = {
  imps: true,
  imp_cold_boots: true,
  files: true,
  file_holds: true,
  slot_leases: true,
  events: true,
  operations: true,
  operation_steps: true,
  event_log: true,
  event_log_outside_writes: true,
  reconcilers: true,
};

export async function openTableCatalog(
  db: ImpQueries,
  columns: ColumnMaps,
  existing: readonly string[],
  options: {
    readonly existingColumns?: ColumnMaps;
    readonly declaredOwners?: DeclaredOwners;
    readonly parts?: 'none' | undefined;
  } = {},
) {
  const layout = await readTableLayout(db);

  const existingColumns = options.existingColumns ?? {};
  const declaredOwners = options.declaredOwners;
  const selected: ColumnMaps = options.parts === 'none' ? {} : columns;

  const definitions = new Map(
    Object.entries(selected).map(([name, map]) => [name, new Map(Object.entries(map))]),
  );

  const owners = new Map<string, string>();
  const features = new Set<string>();

  for (const name of existing) {
    invariant(!definitions.has(name) && !owners.has(name), `Table already registered: ${name}`);

    owners.set(name, 'existing');
  }

  for (const [name, map] of Object.entries(existingColumns)) {
    invariant(owners.has(name), 'Only a legacy owner may declare existing columns.');
    requireColumns(name, new Map(Object.entries(map)), layout);
  }

  const register = (feature: string, own: object, perImp: object, secrets: object = {}) => {
    invariant(feature.length > 0 && !features.has(feature), `Feature already opened: ${feature}`);

    const tables = new Map<string, Table>();

    for (const group of [own, perImp]) {
      for (const [name, rule] of Object.entries({ ...group })) {
        invariant(
          !owners.has(name) &&
            !tables.has(name) &&
            !Object.hasOwn(CORE, name) &&
            !MIGRATION_TABLES.has(name),
          `Table already owned: ${name}`,
        );

        if (declaredOwners) {
          const declaration = declaredOwners[name];

          invariant(declaration?.feature === feature, `Wrong table owner: ${name}`);
          invariant(declaration.rule === rule, `Wrong table rule: ${name}`);
        }

        const map = definitions.get(name);

        invariant(map, `Unknown table: ${name}`);

        const physical = requireColumns(name, map, layout);

        const key = physical
          .filter((column) => column.keyOrder > 0)
          .map((column) => column.columnName);

        invariant(key.length > 0, `Missing primary key: ${name}`);

        const impColumn = map.get('impID');

        if (group === perImp) {
          invariant(
            rule === 'part' || rule === 'right' || rule === 'stays',
            'Unknown per-imp table rule.',
          );

          invariant(
            impColumn !== undefined &&
              physical.some(
                (column) =>
                  column.columnName === impColumn &&
                  column.referencesImp === 1 &&
                  column.cascades === 1,
              ),
            `Expected an impID with cascading deletion: ${name}`,
          );

          invariant(impColumn === 'impID' || !map.has(impColumn), 'The imp ID column is reserved.');
        } else {
          invariant(rule === 'outlives' || rule === true, 'Unknown own table rule.');

          invariant(
            !physical.some((column) => column.referencesImp === 1) &&
              (impColumn === undefined || rule === 'outlives'),
            'An imp table must be scoped or outlive the imp.',
          );
        }

        tables.set(name, { name, columns: map, key, rule });
      }
    }

    for (const [name, fields] of Object.entries({ ...secrets })) {
      const table = tables.get(name);

      invariant(
        table &&
          Array.isArray(fields) &&
          fields.every((field) => typeof field === 'string' && table.columns.has(field)),
        'Undeclared secret column.',
      );
    }

    features.add(feature);

    for (const name of tables.keys()) {
      owners.set(name, feature);
    }

    return tables;
  };

  const requireOwners = (registered: ReadonlySet<string>) => {
    for (const feature of features) {
      invariant(registered.has(feature), `Unregistered table owner: ${feature}`);
    }

    for (const name of layout.keys()) {
      invariant(
        owners.has(name) || Object.hasOwn(CORE, name) || MIGRATION_TABLES.has(name),
        `No owner for ${name}`,
      );
    }

    for (const name of definitions.keys()) {
      invariant(owners.has(name), `Unopened table: ${name}`);
    }
  };

  return { register, requireOwners };
}

function requireColumns(
  name: string,
  map: ReadonlyMap<string, string>,
  layout: Awaited<ReturnType<typeof readTableLayout>>,
) {
  const physical = layout.get(name);

  invariant(physical && /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name), `Unknown table: ${name}`);

  const mapped = new Set(map.values());

  invariant(
    mapped.size === map.size &&
      mapped.size === physical.length &&
      physical.every((column) => mapped.has(column.columnName)),
    `Invalid columns: ${name}`,
  );

  return physical;
}
