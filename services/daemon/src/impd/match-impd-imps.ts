import { readImpWorkIds } from '../imps/imps/read-imp-work-ids';
import type { createImpdLifecycle } from './create-impd-lifecycle';
import type { createImpdTables } from './create-impd-tables';
import type { ImpdDeps } from './impd-deps';

interface ReconciledImps {
  readonly reconcileImps: () => Promise<void>;
}

export async function matchImpdImps(
  deps: Pick<ImpdDeps, 'db' | 'clock' | 'background'>,
  lifecycle: Pick<ReturnType<typeof createImpdLifecycle>, 'begin' | 'stopping'>,
  imps: ReconciledImps,
  tableCore: Pick<Awaited<ReturnType<typeof createImpdTables>>['tableCore'], 'recoverClaims'>,
): Promise<void> {
  lifecycle.begin('match');

  await imps.reconcileImps();

  lifecycle.begin('claims');

  await tableCore.recoverClaims({
    clock: deps.clock,
    stopping: lifecycle.stopping,
    background: deps.background,
    readBusy: () => readImpWorkIds(deps.db),
  });

  lifecycle.begin('afterImps');
}
