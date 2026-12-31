import type { createImpdLifecycle } from './create-impd-lifecycle';
import type { createImpdTables } from './create-impd-tables';
import type { ImpdDeps } from './impd-deps';
import { readImpWorkIds } from './read-imp-work-ids';

// Lets the cut creates, restores, growths and removals go on, each in the turn of its imp, and then
// hands each claimed imp without open work to its owner.
export async function startLongWork(
  deps: Pick<ImpdDeps, 'clock' | 'background'>,
  lifecycle: Pick<ReturnType<typeof createImpdLifecycle>, 'begin' | 'stopping'>,
  governed: Readonly<{ creates: { resumeCreates: () => Promise<void> } }>,
  tableCore: Pick<Awaited<ReturnType<typeof createImpdTables>>['tableCore'], 'recoverClaims'>,
): Promise<void> {
  lifecycle.begin('long-work');

  await governed.creates.resumeCreates();

  lifecycle.begin('claims');

  await tableCore.recoverClaims({
    clock: deps.clock,
    stopping: lifecycle.stopping,
    background: deps.background,
    readBusy: readImpWorkIds,
  });
}
