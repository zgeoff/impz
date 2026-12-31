import { buildBackupsOffError } from '../features/backups/backup-service';
import type { BackupService } from '../features/backups/backup-service';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createBackupRoutes(os: RpcImplementer, deps: RouterDeps) {
  const requireBackups = (): BackupService => {
    if (deps.backups === null) {
      throw buildBackupsOffError();
    }

    return deps.backups;
  };

  return {
    run: os.backups.run.handler((context) =>
      requireBackups().runBackup(context.context.requireLive),
    ),
    list: os.backups.list.handler(() => requireBackups().readStatus()),
    restore: os.backups.restore.handler((context) =>
      requireBackups().restoreBackup(context.input, context.context.requireLive),
    ),
    check: os.backups.check.handler(async (context) => {
      await requireBackups().checkBackups(context.input.subset, context.context.requireLive);

      return {};
    }),
  };
}
