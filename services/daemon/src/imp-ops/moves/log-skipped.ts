import { toCoreImpID } from '../../core/to-core-imp-id';
import type { Imps } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

// A set carries the imp's disk, its checkpoints and its header, with its grants, so the move says
// what each feature leaves behind.
export async function logSkipped(
  imps: Pick<Imps, 'readLeftBehind'>,
  imp: ImpRecord,
): Promise<void> {
  const left = await imps.readLeftBehind(toCoreImpID(imp.id));

  for (const each of left) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning('{left} do not travel in a move over a set', { left: each });
  }
}
