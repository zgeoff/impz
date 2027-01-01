import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { DiskOperations } from '../../drivers/disk/types';
import type { ArtifactService } from '../../files/artifacts/types';
import type { ObservedImpFact } from '../../state/types';
import type { FilesID } from '../../tables/types';
import type { HeldRecord } from '../../turns/types';
import type { BootDependencies } from '../boot/types';
import type { StartHookCalls } from '../hooks/types';

interface RestoreBootOptions {
  readonly signal?: AbortSignal;
}

interface RestoreParent {
  readonly operationId: string;
  readonly step: 'boot' | 'halt';
}

export interface RestoreCalls {
  readonly db: ImpDatabase;
  readonly startHooks: Pick<StartHookCalls, 'runAfterStart'>;
  readonly disk: Pick<
    DiskOperations,
    'stageDisk' | 'swapDisk' | 'dropStage' | 'markMemoryUsed' | 'clearMemoryMark'
  >;
  readonly now: () => number;
  readonly prepareRestart: (imp: HeldRecord) => Promise<(trx: ImpTransaction) => Promise<void>>;
  readonly halt: (imp: HeldRecord) => Promise<ObservedImpFact | null>;
  readonly boot: (
    imp: HeldRecord,
    parent: RestoreParent,
    record: unknown,
    options?: RestoreBootOptions,
  ) => Promise<ObservedImpFact | null>;
  readonly settleRestoredGuest: (imp: HeldRecord) => Promise<ObservedImpFact | null>;
  readonly readUnusedMemory: (id: string) => Promise<FilesID | null>;
  readonly writeHolds: (trx: ImpTransaction, id: string, needs: string | null) => Promise<void>;
  readonly clearMemory: (id: string) => Promise<void>;
}

export interface RestoreDependencies
  extends Pick<RestoreCalls, 'now' | 'startHooks'>, BootDependencies {
  readonly findPaths: (id: string) => { readonly snapshotDir: string };
  readonly disk: DiskOperations;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;
}
