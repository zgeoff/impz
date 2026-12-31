import invariant from 'tiny-invariant';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import { toHeldRecord } from '../core/turns/to-held-record';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toClaimKey } from '../platform/db/to-imp-claim';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { LeaseDeps } from './create-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { PartTurns } from './types';

interface LeaseCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'openTables' | 'transact' | 'appendChange'
> {
  readonly db: ImpDatabase;
  readonly turns: PartTurns;
}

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
    listImps: async () => {
      const imps = await listImps(core.db);

      return imps.map((row) => ({
        id: row.id,
        name: row.name,
        owner: row.owner,
        labels: row.labels,
        project: row.project,
        isHidden: row.claim?.isHidden === true,
      }));
    },
    withImp: async (id, work) => {
      const imp = await readImpById(core.db, id);

      if (!imp) {
        return buildRefused('NOT_FOUND', 'The imp no longer exists.');
      }

      return core.turns.withImp({ kind: 'resolved', imp }, (held) =>
        work(async () => {
          const updated = await readImpById(core.db, id);

          invariant(updated, 'The imp disappeared during its turn.');

          await core.turns.requireRunningImp(toHeldRecord(held, updated));
        }),
      );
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
