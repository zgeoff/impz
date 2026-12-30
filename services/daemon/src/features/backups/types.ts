import type { BackupRestore, Imp } from '@impz/api';
import type { RunCreateRequest } from '../../core/create/types';
import type { Files, Hold } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import type { AbsentImage, ImageRecord } from '../../platform/db/image-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { buildRestoredInput } from './build-restored-input';
import type { Restic } from './restic';

export type SkippedGrant = BackupRestore['skippedGrants'][number];

export type LoweredCpuLimit = NonNullable<BackupRestore['loweredCpuLimits']>[number];

type RestoredInput = ReturnType<typeof buildRestoredInput>['input'];

interface RestoredCreate extends Omit<RestoredInput, 'image'> {
  readonly image: AbsentImage | ImageRecord;
  readonly networkIds: readonly string[];
  readonly diskFiles: { readonly id: string; readonly diskBytes: number };
  readonly onInserted: (trx: ImpTransaction, created: ImpRecord) => Promise<void>;
}

export interface RestoredFilesDeps {
  readonly files: Pick<Files, 'createFiles'>;
  readonly restic: Pick<Restic, 'restore'>;

  // keeps the downloaded files of the imp that is being restored; the next start drops it
  readonly restoreHold: Hold;
}

export interface RestoredImpDeps extends RestoredFilesDeps {
  readonly db: ImpDatabase;
  readonly imps: {
    readonly toApi: (imp: ImpRecord) => Promise<Imp>;
    readonly readCpuHost: () => { readonly hostCpus: number };
  };
  readonly requireCreatable: (input: RestoredInput) => Promise<void>;
  readonly runCreate: (request: Readonly<RunCreateRequest<RestoredCreate>>) => Promise<ImpRecord>;
  readonly files: Pick<Files, 'createFiles' | 'dropFiles'>;
  readonly transactions: Pick<Transactions, 'transact'>;
  readonly networks: {
    readonly writeMissingNetworks: (
      names: readonly string[],
    ) => Promise<{ readonly ids: readonly string[]; readonly created: readonly string[] }>;
    readonly removeEmptyNetworks: (names: readonly string[]) => Promise<void>;
  };

  // the image here that has the digest, whatever its name is by now
  readonly readImage: (digest: string) => Promise<ImageRecord | undefined>;
}
