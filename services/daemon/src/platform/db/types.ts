import type { ExpressionBuilder, Updateable } from 'kysely';

// A narrower view of a table, as one writer sees it
export type TableUpdate<Columns> = Updateable<Columns>;

export type TableExpression<Database, Table extends keyof Database & string> = ExpressionBuilder<
  Database,
  Table
>;

// The values in the move tables of older releases, which keep the record of finished moves
export type SendPhase = 'open' | 'fetched' | 'accepted' | 'committed';

export type SendOutcome = 'moved' | 'aborted';
