import { BackupRunSchema, parseStoredBackupRestore } from '@impz/api';
import type { Handlers, HostCall, LiveCredential, Principal } from '../../api/types';
import type { Begun } from '../../core/events/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { BackupError } from './backup-error';
import type { BackupWorkName } from './create-backup-operations';
import { createBackupService } from './create-backup-service';
import type { BackupCall } from './types';

// A run falls due by the time since the last one, so a short look keeps a restart of impd from
// putting it off by a whole interval.
const LOOK_EVERY_S = 300;

const BACKUPS_OFF = buildRefused(
  'PRECONDITION_FAILED',
  'backups are off: set IMP_BACKUP_REPOSITORY and IMP_BACKUP_PASSWORD_FILE, and restart imp-host',
);

interface BackupEnd {
  // the report, as its operation stores it
  readonly result: unknown;
}

interface BackupsDeps {
  // null while no repository is set
  readonly service: Parameters<typeof createBackupService>[0] | null;
  readonly readLive: (principal: Principal) => Promise<LiveCredential | Refused>;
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

  const beginWork = (
    name: BackupWorkName,
    call: HostCall,
    work: (asked: BackupCall) => Promise<unknown>,
  ) => {
    const principal = call.caller.principal;

    // the work can wait long for its turn, and asks again then
    const requireLive = async () => {
      const live = await deps.readLive(principal);

      if (isRefused(live)) {
        throw new BackupError(live.code, live.message);
      }
    };

    return deps.begin(principal.id, () =>
      deps.runOperation(name, (signal) => work({ requireLive, signal }), call),
    );
  };

  const procedures: Handlers<'backups'> = {
    backups: {
      run: async (_input, call) => {
        if (service === null) {
          return BACKUPS_OFF;
        }

        const begun = await beginWork('run', call, service.runBackup);

        return call.answer(begun, (ended) =>
          Promise.try(() => BackupRunSchema.parse(ended.result)),
        );
      },

      list: () => (service === null ? Promise.resolve(BACKUPS_OFF) : service.readStatus()),

      restore: async (input, call) => {
        if (service === null) {
          return BACKUPS_OFF;
        }

        const begun = await beginWork('restore', call, (asked) =>
          service.restoreBackup(input, asked),
        );

        return call.answer(begun, (ended) =>
          Promise.try(() => parseStoredBackupRestore(ended.result)),
        );
      },

      check: async (input, call) => {
        if (service === null) {
          return BACKUPS_OFF;
        }

        const begun = await beginWork('check', call, async (asked) => {
          await service.checkBackups(input.subset, asked);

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
