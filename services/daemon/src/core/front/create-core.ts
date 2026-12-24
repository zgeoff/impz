import { formatImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { ImpCheckpointHooks } from '../../imps/imps/imp-service';
import { appendImpChange } from '../../platform/db/append-imp-change';
import {
  listImps,
  readImpById,
  updateImpActivity,
  updateImpAwakeUntil,
} from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildMovingError, buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isRefused } from '../is-refused';
import type { Core, Held } from '../types';
import { buildWritableImp } from './build-writable-imp';
import { catchRefusal } from './catch-refusal';
import { createOpenTables } from './create-open-tables';
import { createTransactions, getOpenTrx } from './create-transactions';
import type { Transactions } from './create-transactions';
import { toCoreImp } from './to-core-imp';

interface CoreDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<ImpCheckpointHooks, 'lockImp' | 'requireRunningImp'>;
  readonly now: () => number;
}

// The core that features stand on, as a front over the imp service and the database.
export function createCore(deps: CoreDeps): Core & Pick<Transactions, 'runTurn'> {
  const transactions = createTransactions(deps.db);
  const transact = transactions.transact;

  const imps: Core['imps'] = {
    listImps: async () => {
      transactions.requireOutsideTrx();

      const records = await listImps(deps.db);

      return records.map((record) => toCoreImp(record));
    },
    withImp: (ask, work) =>
      transactions.runTurn(() =>
        catchRefusal(async () => {
          const record = await readImpById(deps.db, ask.id);

          if (record === undefined) {
            throw buildNotFoundError('imp', ask.id);
          }

          return deps.imps.lockImp({ kind: 'resolved', imp: record }, async (locked) => {
            const checked = await transact((trx) => imps.writeImp(trx, ask, {}));

            return isRefused(checked) ? checked : work(buildHeld(deps.imps, locked));
          });
        }),
      ),
    writeImp: (trx, ask, change) =>
      catchRefusal(async () => {
        const db = getOpenTrx(trx).db;

        const record = await readImpById(db, ask.id);

        if (record === undefined) {
          throw buildNotFoundError('imp', ask.id);
        }

        if (record.moveState !== null) {
          throw buildMovingError(formatImpRef(record));
        }

        const refused = ask.by === 'impd' ? null : await ask.by(trx, toCoreImp(record));

        if (refused !== null) {
          return refused;
        }

        if (change.lastActiveAtMs !== undefined) {
          await updateImpActivity(db, record.id, new Date(change.lastActiveAtMs));
        }

        if (change.awakeUntilMs !== undefined) {
          await updateImpAwakeUntil(db, record.id, change.awakeUntilMs);
        }

        return buildWritableImp(trx, toCoreImp(record));
      }),
  };

  return {
    imps,
    transact,
    runTurn: transactions.runTurn,
    openTables: createOpenTables(deps.db, transactions),
    appendEvent: async (trx, event) => {
      const open = getOpenTrx(trx);

      const record = await readImpById(open.db, event.impID);

      invariant(record, 'an event names an imp that is gone');

      await appendImpChange(open.db, open.atMs, record, { reason: event.kind, detail: event.body });
    },
    writeLog: (imp, message, values) => {
      getImpdLogger('imps').with({ imp: imp.name }).info(message, values);
    },
    now: deps.now,
  };
}

function buildHeld(imps: CoreDeps['imps'], locked: LockedImp): Held {
  const current = { imp: locked };

  return {
    get imp() {
      return toCoreImp(current.imp);
    },
    start: () =>
      catchRefusal(async () => {
        current.imp = await imps.requireRunningImp(current.imp);

        return null;
      }),
  };
}
