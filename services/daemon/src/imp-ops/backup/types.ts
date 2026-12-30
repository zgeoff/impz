import type { BackupRestore } from '@impz/api';
import type { BackupStateFile } from '../../features/backups/create-backup-state';
import type { Restic } from '../../features/backups/restic';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import type { TokenStore } from '../../services/access/auth/token-store';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpGrants } from '../imp-grants';

export interface RestoreDeps {
  readonly dataDir: string;
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<
    Imps,
    'createImp' | 'destroyImp' | 'destroyImpId' | 'requireFreeName' | 'readCpuHost'
  >;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly networks: Pick<NetworkService, 'writeMissingNetworks' | 'removeEmptyNetworks'>;
  readonly storage: Pick<StorageBackend, 'createImpDisk' | 'resolveImpPaths'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly restic: Pick<Restic, 'unlock' | 'listSnapshots' | 'dump' | 'restore'>;
  readonly paths: Pick<ReturnType<typeof buildBackupPaths>, 'tree' | 'restoreDir'>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;
  readonly now: () => Date;
  readonly state: BackupStateFile;
}

export type SkippedGrant = BackupRestore['skippedGrants'][number];

export type LoweredCpuLimit = NonNullable<BackupRestore['loweredCpuLimits']>[number];
