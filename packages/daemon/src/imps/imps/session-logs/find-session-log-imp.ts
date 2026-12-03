import type { ImpRecord } from '../../../platform/db/list-imps';
import { dialImpAgent } from '../dial-imp-agent';
import type { ImpContext } from '../imp-context';
import type { SessionLogImp } from './session-log-service';

export function findSessionLogImp(
  context: Pick<ImpContext, 'findPaths' | 'vms'>,
  imp: Readonly<Pick<ImpRecord, 'id' | 'name' | 'state' | 'vmId'>>,
): SessionLogImp {
  const paths = context.findPaths(imp.id);

  return {
    id: imp.id,
    state: imp.state,
    dial: dialImpAgent(context.vms, imp),
    sessionLogsDir: paths.sessionLogsDir,
  };
}
