import type { HeldRecord } from '../../core/turns/types';
import type { Imps } from '../../imps/imps/imp-service';

// a stopped or sleeping imp as it is, and a running one stopped, which a lease can forbid
export async function haltRunning(
  imps: Pick<Imps, 'haltImp' | 'requireUnleased'>,
  imp: HeldRecord,
): Promise<HeldRecord> {
  if (imp.state === 'stopped' || imp.state === 'sleeping') {
    return imp;
  }

  await imps.requireUnleased(imp, false);

  return imps.haltImp(imp);
}
