import { parseStoredStorageGc } from '@impz/api';
import type { Handlers } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import { createHostInfoReader } from './create-host-info-reader';
import { createHostWarnings } from './create-host-warnings';
import type { HostUpkeepDeps } from './types';

export function createHostUpkeep(deps: HostUpkeepDeps) {
  const version = deps.facts.version;
  const host = createHostInfoReader(deps);
  const warnings = createHostWarnings(deps);

  const procedures: Handlers<'host-upkeep'> = {
    system: {
      info: async (_, call) => {
        const info = await host.readInfo();

        // Read last, because the caller's access can end while the host is read.
        const live = await call.readCaller();

        const own = warnings.listInfoWarnings({
          isHostReader: live.caller.access.isHostReader(live.nowMs),
          isDiskLow: info.storage.isLow,
        });

        return { ...info, warnings: own };
      },

      features: () => Promise.resolve({ version, features: host.readFlags() }),

      fits: async (input, call) => {
        const live = await call.readCaller();

        return deps.readFit(input, { principal: live.caller.principal, nowMs: live.nowMs });
      },

      gc: async (input, call) => {
        const ask = {
          isDryRun: input.dryRun ?? false,
          isOrphans: input.orphans ?? false,
          isSecretFiles: input.secretFiles ?? false,
          isRemoveSecretFiles: input.removeSecretFiles ?? false,
        };

        const begun = await deps.begin(call.caller.principal.id, () =>
          deps.work.cleanUp(ask, call),
        );

        return call.answer(begun, (ended) => Promise.try(() => parseStoredStorageGc(ended.result)));
      },

      copyDatabase: async (input, call) => {
        await call.readCaller();

        const copy = await deps.work.writeDatabaseCopy(
          input.name ?? buildCopyName(deps.clock.now()),
        );

        if (isRefused(copy)) {
          return copy;
        }

        // A restore script prints these fields in this order.
        return {
          path: copy.path,
          sizeBytes: copy.sizeBytes,
          lastMigration: copy.lastMigration,
          impVersion: version,
          createdAt: copy.createdAt,
          integrity: copy.integrity,
        };
      },
    },
  };

  return {
    name: 'host-upkeep' as const,
    procedures,
    listWarnings: warnings.listWarnings,
    afterImps: warnings.runCheck,
    loops: [{ name: 'host-warnings', everyMs: 60_000, run: warnings.runCheck }],
  };
}

function buildCopyName(now: number): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replaceAll(/[-:]/gu, '').replace('T', '-');

  return `imp-${stamp}`;
}
