import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { ImpID, Trx } from '../../core/tables/types';
import type { ImpWriter } from '../../core/write-imp/imp-writer';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import type { PreparedSessions } from './types';

interface PreparedSessionsDeps {
  readonly openTables: OpenTables<Rows['perImp']>;
  readonly transact: <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;
  readonly imps: Pick<ImpWriter, 'writeImp'>;
  readonly now: () => number;
}

export function createPreparedSessions(deps: PreparedSessionsDeps): PreparedSessions {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  return {
    probe: async (impID, generation) => {
      const rows = await tables
        .select()
        .from('prepared_sessions')
        .where('impID', '=', toTagged<ImpID>(impID))
        .where('generation', '=', generation)
        .list();

      return rows.length > 0;
    },
    write: (impID, session) =>
      deps.transact(async (trx) => {
        session.signal?.throwIfAborted();
        const id = toTagged<ImpID>(impID);

        const imp = await deps.imps.writeImp(trx, { id, by: 'impd' }, {});

        if (isRefused(imp)) {
          return imp;
        }

        const rows = await tables
          .select(trx)
          .from('prepared_sessions')
          .where('impID', '=', id)
          .list();

        const kept = new Set([session.generation, ...session.listed]);

        for (const row of rows) {
          if (!kept.has(row.generation)) {
            await tables.removeFor(trx, imp, 'prepared_sessions', { generation: row.generation });
          }
        }

        if (!rows.some((row) => row.generation === session.generation)) {
          await tables.putFor(trx, imp, 'prepared_sessions', {
            generation: session.generation,
            atMs: deps.now(),
          });
        }

        // a throw takes the rows back, so an open that ran out of time leaves none
        session.signal?.throwIfAborted();

        return null;
      }),
  };
}
