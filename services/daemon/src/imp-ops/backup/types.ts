import type { BackupStateFile } from '../../features/backups/create-backup-state';
import type { Restic } from '../../features/backups/restic';
import type { RestoredImpDeps } from '../../features/backups/types';
import type { Imps } from '../../imps/imps/imp-service';
import type { OpenImpDatabase } from '../../platform/db/open-database';
import type { TokenStore } from '../../services/access/auth/token-store';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';

export interface RestoreDeps extends Omit<RestoredImpDeps, 'readImage'> {
  readonly dataDir: string;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<Imps, 'toApi' | 'requireFreeName' | 'readCpuHost'>;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly restic: Pick<Restic, 'unlock' | 'listSnapshots' | 'dump' | 'restore'>;
  readonly paths: Pick<ReturnType<typeof buildBackupPaths>, 'tree' | 'restoreDir'>;
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;
  readonly now: () => Date;
  readonly state: BackupStateFile;
}
