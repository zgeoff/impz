import type { publicParts } from '@impz/api';
import invariant from 'tiny-invariant';
import type { RegisteredPart } from '../api/registered-part';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { createLeases } from '../features/leases/create-leases';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { removeTokenGrants } from '../platform/db/remove-token-grants';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { openAccessTables } from '../services/access/open-access-tables';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { Part } from './types';

export { readValue as readHostIdentity } from '../services/host-identity/read-value';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export interface PartTurns {
  readonly withImp: <T>(target: ImpTarget, work: (held: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

interface PartCore extends Pick<
  Tables,
  'imps' | 'openTables' | 'appendChange' | 'transact' | 'requireOwners' | 'readLegacyQueries'
> {
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly db: ImpDatabase;
  readonly turns: PartTurns;
}

export function createParts(
  core: PartCore,
  selection?: 'none',
): {
  readonly parts: readonly Part[];
  readonly activity: ReturnType<typeof createGuestActivity> | null;
  readonly access: ReturnType<typeof openAccessTables>;
} {
  const access = openAccessTables({
    ...core,
    dropGrants: (trx, ids, names) => removeTokenGrants(core.readLegacyQueries(trx), ids, names),
  });

  if (selection === 'none') {
    core.checkList();
    core.requireOwners(new Set(['access']));

    return { parts: [], activity: null, access };
  }

  const activity = createGuestActivity();

  const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [
    { name: 'access' },
    activity,
    createTunnels(tunnelChannels),
    createLeases({
      openTables: core.openTables,
      writeImp: core.imps.writeImp,
      transact: core.transact,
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
          isHidden: row.moveState === 'receiving' || row.moveState === 'moved',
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
    }),
  ];

  core.checkList();
  core.requireOwners(requireRegisteredParts(folders, parts));

  return { parts, activity, access };
}
