import { expectTypeOf, test } from 'bun:test';
import type { Imp, WritableImp } from '../write-imp/imp';
import type { TableRows } from './table-rows';
import type { OpenTables, Tables, TablesSpec } from './tables';
import type { ImpID, Trx } from './types';

function setupTest() {
  return {
    checkpoints: {
      impID: 'imp_id',
      id: 'id',
      label: 'label',
      diskBytes: 'disk_bytes',
      sizeBytes: 'size_bytes',
      createdAtMs: 'created_at',
    },
  } as const;
}

test('it reserves the imp identifier even for stored variables and unions', () => {
  interface Rows {
    own: object;
    perImp: { links: { impID: ImpID; path: string } };
  }

  interface Row {
    path: string;
  }

  type Bad = Row & { impID: ImpID };

  type Physical = Row & { imp_id: string };

  type Unknown = Row & { extra: string };

  const signatures = (links: Tables<Rows, 'links'>) => {
    type Input<T extends object> = Parameters<typeof links.putFor<'links', T>>[3];

    type Filter<T extends object> = Parameters<typeof links.removeFor<'links', T>>[3];

    type Revocation<T extends object> = Parameters<typeof links.revokeFor<'links', T>>[3];

    expectTypeOf<Input<Bad>>().toBeNever();
    expectTypeOf<Input<Physical>>().toBeNever();
    expectTypeOf<Input<Unknown>>().toBeNever();
    expectTypeOf<Input<Row | Bad>>().toBeNever();
    expectTypeOf<Filter<Bad>>().toBeNever();
    expectTypeOf<Filter<Physical>>().toBeNever();
    expectTypeOf<Filter<Unknown>>().toBeNever();
    expectTypeOf<Revocation<Bad>>().toBeNever();
    expectTypeOf<Revocation<Physical>>().toBeNever();
    expectTypeOf<Revocation<Unknown>>().toBeNever();
    expectTypeOf<Row>().toExtend<Input<Row>>();
    expectTypeOf<Row>().toExtend<Filter<Row>>();
    expectTypeOf<Row>().toExtend<Revocation<Row>>();
  };

  expectTypeOf(signatures).toBeFunction();
});

test('it separates own tables, rights and retained rows', () => {
  interface Rows {
    own: { keys: { value: string } };
    perImp: { links: { impID: ImpID }; flags: { impID: ImpID }; runs: { impID: ImpID } };
  }

  type Opened = Tables<Rows, 'links'>;

  expectTypeOf<Parameters<Opened['put']>[1]>().toEqualTypeOf<'keys'>();
  expectTypeOf<Parameters<Opened['remove']>[1]>().toEqualTypeOf<'keys'>();
  expectTypeOf<Parameters<Opened['putFor']>[2]>().toEqualTypeOf<'links' | 'flags' | 'runs'>();
  expectTypeOf<Parameters<Opened['removeFor']>[2]>().toEqualTypeOf<'links' | 'flags' | 'runs'>();
  expectTypeOf<Parameters<Opened['revokeFor']>[2]>().toEqualTypeOf<'links'>();
  expectTypeOf<Parameters<Opened['putFor']>[1]>().toEqualTypeOf<WritableImp>();
  expectTypeOf<Imp>().not.toExtend<WritableImp>();
  expectTypeOf<Trx>().not.toHaveProperty('db');
});

test('it rejects core tables and conflicting ownership and requires retained rows to be marked', () => {
  type Double = TablesSpec<{ own: { x: object }; perImp: { x: { impID: ImpID } } }>;

  type Core = TablesSpec<{ own: { imps: object }; perImp: object }>;

  type Owner = TablesSpec<{ own: { receipt: { impID: ImpID } }; perImp: object }>;

  expectTypeOf<Double>().toBeNever();
  expectTypeOf<Core>().toBeNever();
  expectTypeOf<Owner['own']['receipt']>().toEqualTypeOf<'outlives'>();
});

test('it derives the checkpoint row shape from the migrated SQLite column types', () => {
  const ctx = setupTest();

  type Rows = TableRows<typeof ctx>;

  expectTypeOf<Rows['checkpoints']>().toEqualTypeOf<{
    readonly impID: ImpID;
    readonly id: string;
    readonly label: string | null;
    readonly diskBytes: number;
    readonly createdAtMs: number;
    readonly sizeBytes: number | null;
  }>();
});

test('it binds the opened checkpoint catalog to the exact generated row type', () => {
  const ctx = setupTest();

  type Rows = TableRows<typeof ctx>;

  interface CheckpointTables {
    own: object;
    perImp: Rows;
  }

  interface Expected {
    readonly impID: ImpID;
    readonly id: string;
    readonly label: string | null;
    readonly diskBytes: number;
    readonly sizeBytes: number | null;
    readonly createdAtMs: number;
  }

  interface Correct {
    own: object;
    perImp: { checkpoints: Expected };
  }

  interface WrongSize {
    own: object;
    perImp: { checkpoints: Omit<Expected, 'sizeBytes'> & { sizeBytes: string } };
  }

  interface MissingID {
    own: object;
    perImp: { checkpoints: Omit<Expected, 'impID'> };
  }

  const check = (open: OpenTables<Rows>) => {
    expectTypeOf<Parameters<typeof open<Correct>>[0]>().toEqualTypeOf<
      TablesSpec<CheckpointTables>
    >();

    expectTypeOf<Parameters<typeof open<WrongSize>>[0]>().toBeNever();
    expectTypeOf<Parameters<typeof open<MissingID>>[0]>().toBeNever();
    expectTypeOf<{ checkpoints: true }>().not.toExtend<TablesSpec<CheckpointTables>['own']>();
  };

  expectTypeOf(check).toBeFunction();
});
