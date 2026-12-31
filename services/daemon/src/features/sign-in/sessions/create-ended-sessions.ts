import invariant from 'tiny-invariant';
import type { Refused } from '../../../core/tables/refused';
import type { OpenTables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { Revocations } from '../../../services/access/auth/revocations';
import { GENERATED_TABLES } from '../generated-tables';
import type { Rows } from '../generated-tables';
import type { DashboardSession } from './types';

interface EndedSessionDeps {
  readonly openTables: OpenTables;
  readonly transact: (write: (trx: Trx) => Promise<void>) => Promise<void | Refused>;
  readonly revocations: Pick<Revocations, 'isRevoked' | 'revoke'>;
  readonly now: () => number;
}

export type EndedSessions = ReturnType<typeof createEndedSessions>;

export function createEndedSessions(deps: Readonly<EndedSessionDeps>) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  const write = async (change: (trx: Trx) => Promise<void>): Promise<void> => {
    const stored = await deps.transact(change);

    invariant(stored === undefined, 'A write of the ended sessions refuses nothing.');
  };

  return {
    // Before a listener opens: revocations are kept in memory alone.
    load: async (): Promise<void> => {
      const rows = await tables.select().from('ended_sessions').list();

      for (const row of rows) {
        deps.revocations.revoke(row.id);
      }
    },
    end: async (sessions: readonly DashboardSession[]): Promise<void> => {
      const open = sessions.filter((session) => !deps.revocations.isRevoked(session.id));

      if (open.length === 0) {
        return;
      }

      await write(async (trx) => {
        for (const session of open) {
          await tables.put(trx, 'ended_sessions', session);
        }
      });

      for (const session of open) {
        deps.revocations.revoke(session.id);
      }
    },
    removeExpired: async (): Promise<void> => {
      const expired = await tables
        .select()
        .from('ended_sessions')
        .where('expiresAtMs', '<=', deps.now())
        .list();

      if (expired.length === 0) {
        return;
      }

      await write(async (trx) => {
        for (const session of expired) {
          await tables.remove(trx, 'ended_sessions', { id: session.id });
        }
      });
    },
  };
}
