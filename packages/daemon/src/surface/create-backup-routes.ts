import { buildBackupsOffError } from '../imp-ops/backup/backup-service';
import type { BackupService } from '../imp-ops/backup/backup-service';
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
    run: os.backups.run.handler(async (context) => {
      await context.context.requireLive();

      const backups = requireBackups();

      return backups.runBackup();
    }),
    list: os.backups.list.handler(() => requireBackups().readStatus()),
    restore: os.backups.restore.handler(async (context) => {
      await context.context.requireLive();

      const backups = requireBackups();

      return backups.restoreBackup(context.input);
    }),
    check: os.backups.check.handler(async (context) => {
      await context.context.requireLive();

      const backups = requireBackups();

      await backups.checkBackups(context.input.subset);

      return {};
    }),
  };
}
