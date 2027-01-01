import type { DB } from '../../platform/db/db';
import type { TableExpression, TableUpdate } from '../../platform/db/types';

declare const claimToken: unique symbol;

export type ClaimToken = string & { readonly [claimToken]: true };

// `builder` marks an imp that builds an image, which no client sees.
export type ImpKind = 'user' | 'builder';

type DiskColumn = 'disk_bytes' | 'disk_changed_at_ms' | 'disk_grow_pending';

// Only writeImpFact opens this view of imps on its transaction.
export type ImpFactDatabase = Omit<DB, 'imps'> & {
  imps: Omit<DB['imps'], DiskColumn> & Record<DiskColumn, number>;
};

export type ImpUpdate = TableUpdate<ImpFactDatabase['imps']>;

export type ImpExpression = TableExpression<ImpFactDatabase, 'imps'>;
