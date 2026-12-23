import type { BackupRestore } from '@impz/api';
import type { TokenStore } from '../../identity/auth/token-store';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpGrants } from '../imp-grants';
import type { Restic } from './restic';

// What a restore records before it writes, so impd can clean up and finish after a restart.
interface RestoreProgress {
  // the backup that an unfinished restore of every imp reads, or null when none is unfinished
  readonly readOpenPoint: () => string | null;
  readonly writeOpenPoint: (pointID: string | null) => void;

  // the ID of the imp that a restore is about to create
  readonly writeRestoringImp: (impID: string) => void;
}

export interface RestoreDeps {
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<Imps, 'createImp' | 'destroyImp' | 'requireFreeName'>;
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
  readonly progress: RestoreProgress;
}

export type SkippedGrant = BackupRestore['skippedGrants'][number];
