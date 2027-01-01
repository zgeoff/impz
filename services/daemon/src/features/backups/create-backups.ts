import { BackupRunSchema, parseStoredBackupRestore } from '@impz/api';
import type { Handlers, HostCall, LiveCredential, Principal } from '../../api/types';
import type { Begun } from '../../core/events/types';
import type { Refused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import type { BackupWorkName } from './create-backup-operations';
import { createBackupService } from './create-backup-service';
import type { BackupCall } from './types';

// A run falls due by the time since the last one, so a short look keeps a restart of impd from
// putting it off by a whole interval.
const LOOK_EVERY_S = 300;

interface BackupEnd {
  // the report, as its operation stores it
  readonly result: unknown;
}

interface BackupsDeps {
  // null while no repository is set
  readonly service: Parameters<typeof createBackupService>[0] | null;
  readonly requireLive: (principal: Principal) => Promise<LiveCredential>;
  readonly begin: (
    startedBy: Principal['id'],
    work: () => Promise<BackupEnd | Refused>,
  ) => Promise<Begun<BackupEnd> | Refused>;

  // Stores the operation once the caller's rights hold, runs `work` as its step, and waits for its
  // end. What `work` answers becomes the result of the operation.
  readonly runOperation: (
    name: BackupWorkName,
    work: (signal: AbortSignal) => Promise<unknown>,
    call: HostCall,
  ) => Promise<BackupEnd | Refused>;
}

export function createBackups(deps: BackupsDeps) {
  const service = deps.service === null ? null : createBackupService(deps.service);
  const intervalS = deps.service?.backup.intervalS ?? LOOK_EVERY_S;

  const requireService = () => {
    if (service === null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message:
          'backups are off: set IMP_BACKUP_REPOSITORY and IMP_BACKUP_PASSWORD_FILE, and restart imp-host',
      });
    }

    return service;
  };

  const beginWork = (
    name: BackupWorkName,
    call: HostCall,
    work: (asked: BackupCall) => Promise<unknown>,
  ) => {
    const principal = call.caller.principal;

    // the work can wait long for its turn, and asks again then
    const requireLive = () => deps.requireLive(principal);

    return deps.begin(principal.id, () =>
      deps.runOperation(name, (signal) => work({ requireLive, signal }), call),
    );
  };

  const procedures: Handlers<'backups'> = {
    backups: {
      run: async (_input, call) => {
        const backups = requireService();

        const begun = await beginWork('run', call, backups.runBackup);

        return call.answer(begun, (ended) =>
          Promise.try(() => BackupRunSchema.parse(ended.result)),
        );
      },

      list: () => Promise.try(() => requireService().readStatus()),

      restore: async (input, call) => {
        const backups = requireService();

        const begun = await beginWork('restore', call, (asked) =>
          backups.restoreBackup(input, asked),
        );

        return call.answer(begun, (ended) =>
          Promise.try(() => parseStoredBackupRestore(ended.result)),
        );
      },

      check: async (input, call) => {
        const backups = requireService();

        const begun = await beginWork('check', call, async (asked) => {
          await backups.checkBackups(input.subset, asked);

          return null;
        });

        return call.answer(begun, () => Promise.resolve(null));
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
