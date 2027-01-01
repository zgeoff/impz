import type { ExpressionBuilder, Updateable } from 'kysely';
import type { DB } from './db';
import type { ImpQueries } from './open-database';

declare const claimToken: unique symbol;

export type ClaimToken = string & { readonly [claimToken]: true };

// A check that a write runs first in its own transaction, with that transaction's queries.
export type LiveCheck = (queries: ImpQueries) => Promise<unknown>;

// The values in the move tables of older releases, which keep the record of finished moves
export type SendPhase = 'open' | 'fetched' | 'accepted' | 'committed';

export type SendOutcome = 'moved' | 'aborted';

export type MoveSendStep = 'prepared' | 'streaming' | 'sent';

// A repo's GitHub ID, by its owner and name in lower case, such as octo-org/widgets, so two
// accounts' repos of one name never share a pin
export interface RepoPin {
  readonly name: string;
  readonly id: number;
}

type DiskColumn = 'disk_bytes' | 'disk_changed_at_ms' | 'disk_grow_pending';

// Only writeImpFact opens this view of imps on its transaction.
export type ImpFactDatabase = Omit<DB, 'imps'> & {
  imps: Omit<DB['imps'], DiskColumn> & Record<DiskColumn, number>;
};

export type ImpUpdate = Updateable<ImpFactDatabase['imps']>;

export type ImpExpression = ExpressionBuilder<ImpFactDatabase, 'imps'>;
