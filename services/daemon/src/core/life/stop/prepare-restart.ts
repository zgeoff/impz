import invariant from 'tiny-invariant';
import { withImpSavepoint } from '../../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { StartTimer } from '../../../platform/process/start-timer';
import { isRefused } from '../../tables/refused';
import { prepareStop } from './prepare-stop';
import type { StopPart, StopTarget } from './types';

export async function prepareRestart(
  imp: StopTarget,
  parts: readonly StopPart[],
  startTimer: StartTimer,
): Promise<(trx: ImpTransaction) => Promise<void>> {
  const finish = await prepareStop(imp, parts, { to: 'stopped', how: 'restart' }, { startTimer });

  invariant(!isRefused(finish));

  return (trx) => finish((write) => withImpSavepoint(trx, write));
}
