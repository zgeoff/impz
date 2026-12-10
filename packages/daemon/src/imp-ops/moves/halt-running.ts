import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';

// a stopped or sleeping imp as it is, and a running one stopped, which a lease can forbid
export async function haltRunning(
  imps: Pick<Imps, 'haltImp' | 'requireUnleased'>,
  imp: LockedImp,
): Promise<LockedImp> {
  if (imp.state === 'stopped' || imp.state === 'sleeping') {
    return imp;
  }

  await imps.requireUnleased(imp, false);

  return imps.haltImp(imp);
}
