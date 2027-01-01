import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ObservedImpFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import type { ChildBoot } from '../boot/build-child-boot';
import type { StartHookCalls } from '../hooks/types';

export interface RestartCalls extends ChildBoot {
  readonly db: ImpDatabase;
  readonly startHooks: Pick<StartHookCalls, 'runAfterStart'>;
  readonly rememberStartup: (imp: HeldRecord) => void;
  readonly hasStrays: (imp: HeldRecord) => boolean;
  readonly prepareRestart: (imp: HeldRecord) => Promise<(trx: ImpTransaction) => Promise<void>>;
  readonly halt: (imp: HeldRecord, recovering: boolean, reason: string) => Promise<ObservedImpFact>;
}
