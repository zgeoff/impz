import type { Refused } from '../tables/refused';
import type { Trx } from '../tables/types';
import type { HeldRecord } from '../turns/types';
import type { Ask, Check } from './ask';
import type { Claim, ClaimToken } from './claim';
import type { ImpChange, WritableImp } from './imp';

type ClaimAsk = Ask & { readonly token: ClaimToken };

type SettingsChange = Omit<ImpChange, 'servicePorts'>;

type ClaimChange = SettingsChange & { readonly claim: Claim | null };

type Keys<Input> = Input extends unknown ? keyof Input : never;

type Only<Shape, Input> = Input &
  Shape &
  (Exclude<Keys<Input>, keyof Shape> extends never ? unknown : never);

export interface ImpWriter {
  readonly claimImp: (
    trx: Trx,
    held: HeldRecord,
    by: Check | 'impd',
    claim: Claim,
  ) => Promise<WritableImp | Refused>;

  // An empty change only checks. A claim change needs its token and expires earlier proofs
  // in this transaction. The new proof permits no writes under a removal-only claim.
  readonly writeImp: {
    <Input extends object>(
      trx: Trx,
      ask: Ask | WritableImp,
      change: Only<SettingsChange, Input>,
    ): Promise<WritableImp | Refused>;
    <Input extends object>(
      trx: Trx,
      ask: ClaimAsk,
      change: Only<ClaimChange, Input>,
    ): Promise<WritableImp | Refused>;
  };
}
