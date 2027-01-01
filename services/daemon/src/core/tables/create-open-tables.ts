import { toRows } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Transaction, Transactions } from './create-transactions';
import type { Table, openTableCatalog } from './open-table-catalog';
import type { OpenTables, Query, TableSet, Tables, TablesSpec } from './tables';
import type { ImpID, Trx } from './types';

interface WriteOptions {
  readonly mode: 'insert' | 'put' | 'remove' | 'revoke';
  readonly getID?: (active: Transaction) => ImpID;
}

type Catalog = Awaited<ReturnType<typeof openTableCatalog>>;

type Row = Record<string, unknown>;

export function createOpenTables(catalog: Catalog, transactions: Transactions): OpenTables {
  return <T extends TableSet, Right extends keyof T['perImp'] & string = never>(
    spec: TablesSpec<T, Right>,
  ): Tables<T, Right> => {
    const tables = catalog.register(spec.feature, spec.own, spec.perImp, spec.secrets);

    const requireTable = (name: string) => {
      const table = tables.get(name);

      invariant(table, `Table not owned: ${name}`);

      return table;
    };

    const write = async (trx: Trx, name: string, input: object, options: WriteOptions) => {
      const table = requireTable(name);
      const mode = options.mode;
      const getID = options.getID;
      const perImp = table.rule !== true && table.rule !== 'outlives';

      invariant(perImp === (getID !== undefined), 'Wrong table scope.');

      invariant(
        mode !== 'revoke' || table.rule === 'right',
        'This table does not allow revocation.',
      );

      const row = mapFields(table, input, perImp);

      if (mode === 'put' || mode === 'insert') {
        invariant(
          row.size + (perImp ? 1 : 0) === table.columns.size,
          'A put needs a complete row.',
        );
      }

      const run = async (active: Transaction) => {
        const id = getID?.(active);
        const impColumn = table.columns.get('impID');

        if (perImp) {
          invariant(impColumn !== undefined && typeof id === 'string', 'Missing imp ID.');

          row.set(impColumn, id);
        }

        const db = active.db.$extendTables<Record<string, Row>>();

        active.markMutation();

        if (mode === 'insert') {
          await db.insertInto(name).values(Object.fromEntries(row)).execute();

          return;
        }

        if (mode === 'put') {
          const fields = Object.fromEntries(row);

          const result = await db
            .insertInto(name)
            .values(fields)
            .onConflict((conflict) => {
              const upsert = conflict.columns([...table.key]).doUpdateSet(fields);

              return id !== undefined && impColumn !== undefined
                ? upsert.where(impColumn, '=', id)
                : upsert;
            })
            .executeTakeFirstOrThrow();

          invariant(
            result.numInsertedOrUpdatedRows !== 0n,
            'The primary key belongs to another imp.',
          );

          return;
        }

        let query = db.deleteFrom(name);

        for (const [column, value] of row) {
          query = query.where(column, 'is', value);
        }

        await query.execute();
      };

      await transactions.write(trx, run, pickWriteKind(table));
    };

    return {
      select: (trx) => {
        transactions.read(trx);

        return {
          from: (name) => buildQuery({ transactions, trx, table: requireTable(name) }, [], []),
        };
      },
      insert: (trx, name, row) => write(trx, name, requireObject(row), { mode: 'insert' }),
      append: (trx, name, row, keep) =>
        appendRows(transactions, trx, requireTable(name), { row, keep }),
      put: (trx, name, row) => write(trx, name, requireObject(row), { mode: 'put' }),
      remove: (trx, name, where) => write(trx, name, where, { mode: 'remove' }),
      putFor: (trx, imp, name, row) =>
        write(trx, name, row, { mode: 'put', getID: (active) => active.requireProof(imp) }),
      removeFor: (trx, imp, name, where) =>
        write(trx, name, where, { mode: 'remove', getID: (active) => active.requireProof(imp) }),
      revokeFor: (trx, id, name, where) =>
        write(trx, name, where, { mode: 'revoke', getID: () => id }),
    };
  };
}

function mapFields(table: Table, input: object, isPerImp: boolean) {
  const prototype: unknown = Object.getPrototypeOf(input);

  invariant(
    prototype === Object.prototype || prototype === null,
    'Expected a plain row or filter.',
  );

  const row = new Map<string, unknown>();

  for (const key of Reflect.ownKeys(input)) {
    invariant(
      typeof key === 'string' && (!isPerImp || key !== 'impID'),
      'The caller cannot supply the imp ID.',
    );

    const column = requireColumn(table, key);
    const value: unknown = Reflect.get(input, key);

    requireValue(value);

    row.set(column, value);
  }

  return row;
}

function requireColumn(table: Table, field: string) {
  const column = table.columns.get(field);

  invariant(column !== undefined, `Unknown column: ${field}`);

  return column;
}

function requireValue(value: unknown): void {
  invariant(
    value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array,
    'Expected a SQLite value.',
  );
}

function pickWriteKind(table: Table) {
  return table.rule === 'outlives' ? 'record' : 'state';
}

interface Condition {
  readonly column: string;
  readonly operator: 'is' | 'is not' | '<' | '<=' | '>' | '>=' | 'in';
  readonly value: unknown;
}

interface Order {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

interface Source {
  readonly transactions: Transactions;
  readonly trx: Trx | undefined;
  readonly table: Table;
}

interface Page {
  readonly count: number;
  readonly skip: number;
}

function buildQuery<Item>(
  source: Source,
  conditions: readonly Condition[],
  order: readonly Order[],
  limit?: Page,
): Query<Item> {
  const table = source.table;

  const next = (condition: Condition) =>
    buildQuery<Item>(source, [...conditions, condition], order, limit);

  return {
    where: (field, operator, value) => {
      requireValue(value);

      const unequal = operator === '!=' ? 'is not' : operator;
      const compare = unequal === '=' ? 'is' : unequal;

      return next({ column: requireColumn(table, field), operator: compare, value });
    },
    whereIn: (field, values) => {
      for (const value of values) {
        requireValue(value);
      }

      return next({ column: requireColumn(table, field), operator: 'in', value: [...values] });
    },
    orderBy: (field, direction) =>
      buildQuery(
        source,
        conditions,
        [...order, { column: requireColumn(table, field), direction }],
        limit,
      ),
    limit: (count, skip = 0) => {
      invariant(Number.isSafeInteger(count) && count >= 0, 'Expected a nonnegative integer limit.');
      invariant(Number.isSafeInteger(skip) && skip >= 0, 'Expected a nonnegative integer skip.');

      return buildQuery(source, conditions, order, { count, skip });
    },
    list: async () => {
      const db = source.transactions.read(source.trx).$extendTables<Record<string, Row>>();
      let query = db.selectFrom(table.name).selectAll();

      for (const item of conditions) {
        if (item.operator === 'in' && Array.isArray(item.value) && item.value.length === 0) {
          return [];
        }

        query = query.where(item.column, item.operator, item.value);
      }

      for (const item of order) {
        query = query.orderBy(item.column, item.direction);
      }

      const page = limit === undefined ? query : query.limit(limit.count).offset(limit.skip);

      const rows = await page.execute();

      return toRows<Item>(
        rows.map((row) =>
          Object.fromEntries([...table.columns].map(([field, column]) => [field, row[column]])),
        ),
      );
    },
  };
}

function requireObject(row: unknown) {
  invariant(typeof row === 'object' && row !== null, 'Expected a row.');

  return row;
}

async function appendRows(
  transactions: Transactions,
  trx: Trx,
  table: Table,
  input: Readonly<{ row: object; keep: number }>,
) {
  const id = requireColumn(table, 'id');
  const row = mapFields(table, input.row, false);
  const keep = input.keep;

  invariant(
    (table.rule === true || table.rule === 'outlives') &&
      table.key.length === 1 &&
      table.key[0] === id &&
      !row.has(id) &&
      row.size + 1 === table.columns.size,
    'Expected a complete own row with a generated ID.',
  );

  invariant(Number.isSafeInteger(keep) && keep > 0, 'Expected a positive retention count.');

  const run = async (active: Transaction) => {
    const db = active.db.$extendTables<Record<string, Row>>();

    active.markMutation();

    const inserted = await db
      .insertInto(table.name)
      .values(Object.fromEntries(row))
      .returning(id)
      .executeTakeFirstOrThrow();

    const position = inserted[id];

    invariant(typeof position === 'number', 'Expected an integer ID generated by SQLite.');

    if (position > keep) {
      await db
        .deleteFrom(table.name)
        .where(id, '<=', position - keep)
        .execute();
    }
  };

  await transactions.write(trx, run, pickWriteKind(table));
}
