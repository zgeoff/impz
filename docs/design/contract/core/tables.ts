import type { WritableImp } from './imp';
import type { ImpID, Trx } from './types';

// the core's own tables; no feature can open one
export type CoreTable =
  | 'imps'
  | 'files'
  | 'file_holds'
  | 'slot_leases'
  | 'events'
  | 'operations'
  | 'operation_steps';

export interface TableSet {
  // a row belongs to the feature, and stays when an imp goes
  readonly own: object;

  // a row is about one imp, has an impID, and goes when the imp goes
  readonly perImp: object;
}

type AllRows<T extends TableSet> = T['own'] & T['perImp'];

type WithoutImp<Row> = Omit<Row, 'impID'>;

type OwnName<T extends TableSet> = keyof T['own'] & string;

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
  readonly limit: (count: number) => Query<Row>;
  readonly list: () => Promise<readonly Row[]>;
}

// One feature's tables. It reads them in any way, and writes a row about an imp only with the proof.
export interface Tables<T extends TableSet> {
  readonly select: (trx?: Trx) => Select<AllRows<T>>;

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
  readonly putFor: <Name extends ImpTableName<T>>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    row: WithoutImp<T['perImp'][Name]>,
  ) => Promise<void>;
  readonly removeFor: <Name extends ImpTableName<T>>(
    trx: Trx,
    imp: WritableImp,
    table: Name,
    where: Partial<WithoutImp<T['perImp'][Name]>>,
  ) => Promise<void>;

  // Takes a right away with no proof, so also from a claimed imp. Only for a table whose spec says
  // "right": there a missing row allows less.
  readonly revokeFor: <Name extends ImpTableName<T>>(
    trx: Trx,
    id: ImpID,
    table: Name,
    where: Partial<WithoutImp<T['perImp'][Name]>>,
  ) => Promise<void>;
}

export interface TablesSpec<T extends TableSet> {
  readonly feature: string;

  // a row that names an imp belongs in perImp, unless it has to outlive the imp, as a ticket does
  readonly own: {
    readonly [Name in keyof T['own']]: T['own'][Name] extends { readonly impID: unknown }
      ? 'outlives'
      : true;
  };

  // part: the feature's part copies it. stays: no copy brings it. right: a part, and revokeFor works.
  readonly perImp: { readonly [Name in keyof T['perImp']]: 'part' | 'stays' | 'right' };

  // columns that a copy of the database leaves out
  readonly secrets?: {
    readonly [Name in keyof AllRows<T>]?: readonly (keyof AllRows<T>[Name] & string)[];
  };
}

// start-up throws when two features open one table, and when nobody opens one
export type OpenTables = <T extends TableSet>(
  spec: Extract<keyof AllRows<T>, CoreTable> extends never ? TablesSpec<T> : never,
) => Tables<T>;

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
