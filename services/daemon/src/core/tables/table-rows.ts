import type { DB } from '../../platform/db/db';
import type { StoredRow } from '../../platform/db/read-table-layout';
import type { ImpID } from './types';

type ColumnMap<Name extends keyof DB> = Readonly<Record<string, keyof StoredRow<Name>>>;

export type TableMaps<Columns> = {
  [Name in keyof Columns]: Name extends keyof DB ? ColumnMap<Name> : never;
};

export type TableRows<Columns extends TableMaps<Columns>> = {
  readonly [Name in keyof Columns]: {
    readonly [Field in keyof Columns[Name]]: Name extends keyof DB
      ? Columns[Name][Field] extends keyof StoredRow<Name>
        ? Field extends 'impID'
          ? ImpID | Extract<StoredRow<Name>[Columns[Name][Field]], null>
          : StoredRow<Name>[Columns[Name][Field]]
        : never
      : never;
  };
};
