import type { ExpressionBuilder, Updateable } from 'kysely';
import type { Principal } from '../caller/types';
import type { DB } from './db';
import type { ImpQueries } from './open-database';

// A principal whose credential was found live, as its rows hold it at `nowMs`.
export interface LiveCredential {
  readonly principal: Principal;
  readonly nowMs: number;
}

// Reads the rows behind a credential in the given queries. It fails with UNAUTHORIZED when one was
// removed, and FORBIDDEN when the credential expired.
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

// where a send ticket stands, as the sender's answers move it
export type SendPhase = 'open' | 'fetched' | 'accepted' | 'committed';

// the sender's one answer for a ticket, written once
export type SendOutcome = 'moved' | 'aborted';

// the steps that the move_sends table's step column names, which an older release wrote
export type MoveSendStep = 'prepared' | 'streaming' | 'sent';

// whether a write to a sender's ticket lands only while the ticket is unexpired, or at any time,
// as the writes of `ask`, `done` and the expiry itself do
export type SendWriteBound = 'before-expiry' | 'any-time';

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
