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
  artifact_arrivals: true,
  file_holds: true,
  slot_leases: true,
  events: true,
  operations: true,
  operation_steps: true,
  event_log: true,
  event_log_outside_writes: true,
  reconcilers: true,
};

export function isCoreTable(name: string): boolean {
  return Object.hasOwn(CORE, name) || MIGRATION_TABLES.has(name);
}

export async function openTableCatalog(
  db: ImpQueries,
  columns: ColumnMaps,
  existing: readonly string[],
  options: {
    readonly declaredOwners?: DeclaredOwners;
    readonly parts?: 'none' | undefined;
    readonly requiredOwners?: ReadonlySet<string>;
  } = {},
) {
  const layout = await readTableLayout(db, 'imps');

  const declaredOwners = options.declaredOwners;

  const selected = Object.entries(columns).filter(([name]) => {
    const owner = declaredOwners?.[name];

    return (
      options.parts !== 'none' ||
      (owner !== undefined && options.requiredOwners?.has(owner.feature) === true)
    );
  });

  const definitions = new Map(selected.map(([name, map]) => [name, new Map(Object.entries(map))]));
  const owners = new Map<string, string>();
  const features = new Set<string>();

  for (const name of existing) {
    invariant(!definitions.has(name) && !owners.has(name), `Table already registered: ${name}`);

    owners.set(name, 'existing');
  }

  const register = (feature: string, own: object, perImp: object, secrets: object = {}) => {
    invariant(feature.length > 0 && !features.has(feature), `Feature already opened: ${feature}`);

    const tables = new Map<string, Table>();

    for (const group of [own, perImp]) {
      for (const [name, rule] of Object.entries({ ...group })) {
        invariant(
          !owners.has(name) && !tables.has(name) && !isCoreTable(name),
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

        if (group === perImp) {
          invariant(isPerImp(rule), 'Unknown per-imp table rule.');
        } else {
          invariant(rule === 'outlives' || rule === true, 'Unknown own table rule.');
        }

        requireScope(name, rule, map, physical);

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

  // needs no part, so a start can refuse a wrong database before it changes anything
  const requireDeclaredTables = () => {
    const unknown = [...layout.keys()].filter(
      (name) => !existing.includes(name) && !definitions.has(name) && !isCoreTable(name),
    );

    // an operator reads this in the log of a release build, where invariant() drops its message
    if (unknown.length > 0) {
      throw new Error(
        `the database has tables that this impd does not know: ${unknown.join(', ')}. Move each one to another database, or drop it, and start impd again`,
      );
    }

    for (const [name, map] of definitions) {
      const physical = requireColumns(name, map, layout);
      const declaration = declaredOwners?.[name];

      if (declaration !== undefined) {
        requireScope(name, declaration.rule, map, physical);
      }
    }
  };

  // needs every part, which opens its own tables
  const requireOwners = (registered: ReadonlySet<string>) => {
    for (const feature of features) {
      invariant(registered.has(feature), `Unregistered table owner: ${feature}`);
    }

    for (const name of definitions.keys()) {
      invariant(owners.has(name), `Unopened table: ${name}`);
    }
  };

  return { register, requireDeclaredTables, requireOwners };
}

type Layout = Awaited<ReturnType<typeof readTableLayout>>;

function requireColumns(name: string, map: ReadonlyMap<string, string>, layout: Layout) {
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

function isPerImp(rule: unknown): rule is 'right' | 'part' | 'stays' {
  return rule === 'part' || rule === 'right' || rule === 'stays';
}

// a row about an imp goes with the imp, and any other table names no imp, or outlives it
function requireScope(
  name: string,
  rule: Rule,
  map: ReadonlyMap<string, string>,
  physical: NonNullable<ReturnType<Layout['get']>>,
) {
  const impColumn = map.get('impID');

  if (!isPerImp(rule)) {
    invariant(
      !physical.some((column) => column.referencesParent === 1) &&
        (impColumn === undefined || rule === 'outlives'),
      'An imp table must be scoped or outlive the imp.',
    );

    return;
  }

  invariant(
    impColumn !== undefined &&
      physical.some(
        (column) =>
          column.columnName === impColumn && column.referencesParent === 1 && column.cascades === 1,
      ),
    `Expected an impID with cascading deletion: ${name}`,
  );

  invariant(impColumn === 'impID' || !map.has(impColumn), 'The imp ID column is reserved.');
}
