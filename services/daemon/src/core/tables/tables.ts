import type { WritableImp } from '../write-imp/imp';
import type { ImpID, Trx } from './types';

export type { TableRows } from './table-rows';

// the core's own tables; no feature can open one
export type CoreTable =
  | 'imps'
  | 'imp_cold_boots'
  | 'files'
  | 'artifact_arrivals'
  | 'file_holds'
  | 'slot_leases'
  | 'events'
  | 'operations'
  | 'operation_steps'
  | 'event_log'
  | 'event_log_outside_writes'
  | 'reconcilers';

export interface TableSet {
  // a row belongs to the feature, and stays when an imp goes
  readonly own: object;

  // a row is about one imp, has an impID, and goes when the imp goes
  readonly perImp: object;
}

type AllRows<T extends TableSet> = T['own'] & T['perImp'];

type InputKeys<Input> = Input extends unknown ? keyof Input : never;

type WithoutImp<Row, Input> = Input &
  Omit<Row, 'impID'> &
  (Exclude<InputKeys<Input>, Exclude<keyof Row, 'impID'>> extends never ? unknown : never);

type OwnName<T extends TableSet> = keyof T['own'] & string;

type SequenceName<T extends TableSet> = {
  [Name in OwnName<T>]: T['own'][Name] extends { readonly id: number } ? Name : never;
}[OwnName<T>];

type ImpTableName<T extends TableSet> = keyof T['perImp'] & string;

// Kysely's selectFrom over these tables alone, in the code
export interface Select<TableRows> {
  readonly from: <Name extends keyof TableRows & string>(table: Name) => Query<TableRows[Name]>;
}

type Compare = '=' | '!=' | '<' | '<=' | '>' | '>=';

export interface Query<Row> {
  readonly where: <Column extends keyof Row & string>(
    column: Column,
    is: Compare,
    value: Row[Column],
  ) => Query<Row>;
  readonly whereIn: <Column extends keyof Row & string>(
    column: Column,
    values: readonly Row[Column][],
  ) => Query<Row>;
  readonly orderBy: (column: keyof Row & string, direction: 'asc' | 'desc') => Query<Row>;

  // `skip` leaves out that many rows first, such as those that a cap keeps
  readonly limit: (count: number, skip?: number) => Query<Row>;
  readonly list: () => Promise<readonly Row[]>;
}

// Only the tables marked 'right' allow deletion without a proof.
export interface Tables<T extends TableSet, Right extends ImpTableName<T> = never> {
  readonly select: (trx?: Trx) => Select<AllRows<T>>;

  readonly insert: <Name extends OwnName<T>>(
    trx: Trx,
    table: Name,
    row: T['own'][Name],
  ) => Promise<void>;

  readonly append: <Name extends SequenceName<T>>(
    trx: Trx,
    table: Name,
    row: Omit<T['own'][Name], 'id'>,
    keep: number,
  ) => Promise<void>;

  // replaces the row with the same primary key, and so does putFor
  readonly put: <Name extends OwnName<T>>(
    trx: Trx,
    table: Name,
    row: T['own'][Name],
  ) => Promise<void>;
  readonly remove: <Name extends OwnName<T>>(
    trx: Trx,
    table: Name,
    where: Partial<T['own'][Name]>,
  ) => Promise<void>;
  readonly putFor: <Name extends ImpTableName<T>, Input extends object>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    row: WithoutImp<T['perImp'][Name], Input>,
  ) => Promise<void>;
  readonly removeFor: <Name extends ImpTableName<T>, Input extends object>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    where: WithoutImp<Partial<T['perImp'][Name]>, Input>,
  ) => Promise<void>;

  // A missing row allows less, so a claim need not delay revocation.
  readonly revokeFor: <Name extends Right, Input extends object>(
    trx: Trx,
    id: ImpID,
    table: Name,
    where: WithoutImp<Partial<T['perImp'][Name]>, Input>,
  ) => Promise<void>;
}

type InvalidName<T extends TableSet> =
  | (keyof AllRows<T> & CoreTable)
  | (keyof T['own'] & keyof T['perImp']);

export type TablesSpec<T extends TableSet, Right extends ImpTableName<T> = never> = [
  InvalidName<T>,
] extends [never]
  ? TableRules<T, Right>
  : never;

interface TableRules<T extends TableSet, Right extends ImpTableName<T>> {
  readonly feature: string;

  // a row that names an imp belongs in perImp, unless it has to outlive the imp, as a ticket does
  readonly own: [keyof T['own']] extends [never]
    ? Record<string, never>
    : {
        readonly [Name in keyof T['own']]: 'impID' extends InputKeys<T['own'][Name]>
          ? 'outlives'
          : true;
      };

  readonly perImp: [keyof T['perImp']] extends [never]
    ? Record<string, never>
    : {
        readonly [Name in keyof T['perImp']]: Name extends Right ? 'right' : 'part' | 'stays';
      };

  // columns that a copy of the database leaves out
  readonly secrets?: {
    readonly [Name in keyof AllRows<T>]?: readonly (keyof AllRows<T>[Name] & string)[];
  };
}

// The core gets this map and the row types from one table definition. Only the core supplies the
// value for the physical column mapped from impID in a perImp table.
export type TableColumns<T extends TableSet> = {
  readonly [Name in keyof AllRows<T>]: {
    readonly [Column in keyof AllRows<T>[Name]]-?: string;
  };
};

// start-up throws when two features open one table, and when nobody opens one
type Mismatched<T extends TableSet, Rows> = {
  [Name in keyof AllRows<T>]: Name extends keyof Rows
    ? [AllRows<T>[Name], Rows[Name]] extends [Rows[Name], AllRows<T>[Name]]
      ? | Exclude<keyof AllRows<T>[Name], keyof Rows[Name]>
        | Exclude<keyof Rows[Name], keyof AllRows<T>[Name]>
      : Name
    : Name;
}[keyof AllRows<T>];

export type OpenTables<Rows = never> = <T extends TableSet, Right extends ImpTableName<T> = never>(
  spec: TablesSpec<T, Right> &
    ([Rows] extends [never] ? unknown : [Mismatched<T, Rows>] extends [never] ? unknown : never),
) => Tables<T, Right>;

export interface LibraryTables {
  readonly feature: string;
  readonly tables: readonly string[];
}

declare const libraryDatabase: unique symbol;

// Kysely over the tables of one library, which only that library's adapter can unwrap. A statement
// on a table that the spec doesn't name throws. Unwrapped with a transaction, it reads inside that
// transaction and writes nothing.
export interface LibraryDatabase {
  readonly [libraryDatabase]: true;
}
