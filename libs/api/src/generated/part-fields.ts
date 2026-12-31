import { PUBLIC as part7 } from './guest-activity/public';
import { PUBLIC as part14 } from './leases/public';
import { PUBLIC as part20 } from './sessions/public';
import { PUBLIC as part27 } from './watchdog/public';

export const partFields = {
  inner: part7.impFields.inner,
  leases: part14.impFields.leases,
  sessions: part20.impFields.sessions,
  agentSilentSince: part27.impFields.agentSilentSince,
};
