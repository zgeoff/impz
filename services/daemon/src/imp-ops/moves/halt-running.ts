import type { HeldRecord } from '../../core/turns/types';
import type { Imps } from '../../imps/imps/imp-service';

// a stopped or sleeping imp as it is, and a running one stopped
export function haltRunning(
  imps: Pick<Imps, 'haltImp'>,
  imp: HeldRecord,
  parentId: string,
): Promise<HeldRecord> {
  if (imp.state === 'stopped' || imp.state === 'sleeping') {
    return Promise.resolve(imp);
  }

  return imps.haltImp(imp, 'asked', { parentId, isMove: true });
}
