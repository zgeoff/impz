import type { ExpressionBuilder, Updateable } from 'kysely';
import type { Principal } from '../caller/types';
import type { DB } from './db';
import type { ImpQueries } from './open-database';

declare const claimToken: unique symbol;

export type ClaimToken = string & { readonly [claimToken]: true };

// A principal whose credential was found live, as its rows hold it at `nowMs`.
export interface LiveCredential {
  readonly principal: Principal;
  readonly nowMs: number;
}

export type RequireLiveCredential = (
  queries: ImpQueries,
  principal: Readonly<Principal>,
  nowMs: number,
) => Promise<LiveCredential>;

// A check that a write runs first in its own transaction, with that transaction's queries.
export type LiveCheck = (queries: ImpQueries) => Promise<unknown>;

// Checks that the credential behind a call is still live, with the queries it is given, and
// returns the principal as its rows hold it now. A service runs it first in the transaction of its
// write; a call from impd itself passes none.
export type LiveGuard = (queries?: ImpQueries) => Promise<LiveCredential>;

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
