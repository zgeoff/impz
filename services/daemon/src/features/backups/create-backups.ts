import type { Handlers } from '../../api/types';
import type { ImpQueries } from '../../platform/db/open-database';
import type { LiveCredential } from '../../platform/db/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { createBackupService } from './create-backup-service';

// A run falls due by the time since the last one, so a short look keeps a restart of impd from
// putting it off by a whole interval.
const LOOK_EVERY_S = 300;

type Principal = LiveCredential['principal'];

interface BackupsDeps {
  // null while no repository is set
  readonly service: Parameters<typeof createBackupService>[0] | null;
  readonly requireLive: (principal: Principal, queries?: ImpQueries) => Promise<LiveCredential>;
}

export function createBackups(deps: BackupsDeps) {
  const service = deps.service === null ? null : createBackupService(deps.service);
  const intervalS = deps.service?.backup.intervalS ?? LOOK_EVERY_S;

  const requireService = () => {
    if (service === null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message:
          'backups are off: set IMP_BACKUP_REPOSITORY (docs/guides/backups.md#set-up-and-check-a-backup)',
      });
    }

    return service;
  };

  // The service asks again once the work before this call has ended.
  const buildGuard = (principal: Principal) => (queries?: ImpQueries) =>
    deps.requireLive(principal, queries);

  const procedures: Handlers<'backups'> = {
    backups: {
      run: (_input, call) =>
        Promise.try(() => requireService().runBackup(buildGuard(call.caller.principal))),
      list: () => Promise.try(() => requireService().readStatus()),
      restore: (input, call) =>
        Promise.try(() => requireService().restoreBackup(input, buildGuard(call.caller.principal))),
      check: async (input, call) => {
        await requireService().checkBackups(input.subset, buildGuard(call.caller.principal));

        return {};
      },
    },
  };

  return {
    name: 'backups' as const,
    procedures,
    flags: { backups: service !== null },
    ...(service !== null && {
      afterImps: service.readProgress,
      listWarnings: service.listWarnings,
      loops: [
        {
          name: 'runs',
          everyMs: Math.min(intervalS, LOOK_EVERY_S) * 1000,
          run: service.runScheduled,
        },
      ],
    }),
  };
}
