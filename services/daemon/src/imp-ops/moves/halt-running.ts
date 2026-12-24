import { toLockedImp } from '../../imps/imps/imp-lock';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';

// a stopped or sleeping imp as it is, and a running one stopped, which a feature can refuse
export async function haltRunning(
  imps: Pick<Imps, 'haltImp' | 'askStop'>,
  imp: LockedImp,
): Promise<LockedImp> {
  if (imp.state === 'stopped' || imp.state === 'sleeping') {
    return imp;
  }

  const finish = await imps.askStop(imp, { to: 'stopped', how: 'asked' });
  const halted = await imps.haltImp(imp);
  const finished = await finish(halted);

  return toLockedImp(halted, finished);
}
