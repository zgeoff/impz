import { callerContract } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toClaimKey } from '../platform/db/to-imp-claim';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { toLegacyPrincipal } from '../services/access/principal/to-legacy-principal';
import { toPrincipalSub } from '../services/access/principal/to-principal-id';
import { toCallerError } from '../services/access/to-caller-error';
import type { LeaseDeps } from './create-guest-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { makeDeclaredRefusal } from './make-declared-refusal';
import type { PartTurns } from './types';

interface LeaseCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'openTables' | 'transact' | 'appendChange'
> {
  readonly db: ImpDatabase;
  readonly turns: PartTurns;
}

const toLeaseRefusal = makeDeclaredRefusal(callerContract.leases.acquire['~orpc'].errorMap);

export function buildLeaseDeps(core: LeaseCore): LeaseDeps {
  return {
    openTables: core.openTables,
    writeImp: core.imps.writeImp,
    transact: core.transact,
    transactForcedStop: (id, joined, work) => {
      invariant(isForcedStopWrite(joined, id), 'Lease cleanup requires this imp’s forced stop.');

      return core.transact(async (trx, atMs) => {
        const current = await core.imps.readImp(id, trx);

        const claim = toClaimKey(current?.claim);
        const token = claim === null ? {} : { token: buildClaimToken(claim.feature, claim.key) };

        const imp = await core.imps.writeImp(trx, { id, by: 'impd', ...token }, {});

        return isRefused(imp) ? imp : work(trx, atMs, imp);
      }, joined);
    },
    appendChange: core.appendChange,
    nowMs: core.db.log.now,
    toPrincipalSub,
    toLegacyPrincipal,
    listImps: () => core.imps.listImps('all'),
    withImp: async (caller, ask, work) => {
      const imp = await readImpById(core.db, ask.id);

      if (!imp) {
        return buildRefused('NOT_FOUND', 'The imp no longer exists.');
      }

      const toRefused = (error: unknown) =>
        toLeaseRefusal(
          toCallerError(error, { principal: caller.principal, nowMs: core.db.log.now() }),
        );

      const start = async (held: HeldRecord) => {
        const updated = await readImpById(core.db, ask.id);

        invariant(updated, 'The imp disappeared during its turn.');

        const started = await toSettledResult(
          core.turns.requireRunningImp(toHeldRecord(held, updated)),
        );

        return started.status === 'fulfilled' ? null : toRefused(started.reason);
      };

      const target = { kind: 'resolved', imp, ...(ask.by !== 'impd' && { by: ask.by }) } as const;

      const result = await toSettledResult(
        core.turns.withImp(target, (held) => work({ start: () => start(held) })),
      );

      return result.status === 'fulfilled' ? result.value : toRefused(result.reason);
    },
    logInfo: (name, message, fields, joined) => {
      const publish = () => {
        getImpdLogger('imps').with({ imp: name }).info(message, fields);
      };

      if (joined === undefined) {
        publish();
      } else {
        publishJoined(joined, publish);
      }
    },
  };
}
