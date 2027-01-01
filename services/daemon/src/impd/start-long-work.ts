import type { createImpdLifecycle } from './create-impd-lifecycle';
import type { ImpdDeps } from './impd-deps';
import type { ImpdTables } from './open-impd-tables';
import { readImpWorkIds } from './read-imp-work-ids';

// Lets the cut creates, restores, growths and removals go on, each in the turn of its imp, and then
// hands each claimed imp without open work to its owner.
export async function startLongWork(
  deps: Pick<ImpdDeps, 'clock' | 'background'>,
  lifecycle: Pick<ReturnType<typeof createImpdLifecycle>, 'begin' | 'stopping'>,
  governed: Readonly<{ imps: { resumeOpenWork: () => Promise<void> } }>,
  tables: Pick<ImpdTables, 'recoverClaims'>,
): Promise<void> {
  lifecycle.begin('long-work');

  await governed.imps.resumeOpenWork();

  lifecycle.begin('claims');

  await tables.recoverClaims({
    clock: deps.clock,
    stopping: lifecycle.stopping,
    background: deps.background,
    readBusy: readImpWorkIds,
  });
}
