import type { OperationIdSource, OperationRunner } from '@impz/durable';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { DiskOperations } from '../../drivers/disk/types';
import type { HeldRecord } from '../../turns/types';

export interface StoppedDiskFit {
  readonly findPaths: (id: string) => { readonly disk: string };

  // false when the filesystem was not unmounted cleanly, so the host leaves it alone
  readonly growFilesystem: (disk: string) => Promise<boolean>;
}

export interface GrowCalls {
  readonly ids: OperationIdSource;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'run' | 'readParked'>;
  readonly db: ImpDatabase;
  readonly disk: Pick<DiskOperations, 'readDiskBytes' | 'growDisk'>;
  readonly fitGuest: (imp: HeldRecord) => Promise<void>;
  readonly waitForWriter: (id: string) => Promise<void>;
  readonly fitHost: (imp: HeldRecord) => Promise<boolean | 'skipped'>;
}
