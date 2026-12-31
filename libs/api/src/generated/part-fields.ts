import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part10 } from './leases/public';
import { PUBLIC as part14 } from './sessions/public';
import { PUBLIC as part20 } from './watchdog/public';

export const partFields = {
  inner: part3.impFields.inner,
  leases: part10.impFields.leases,
  sessions: part14.impFields.sessions,
  agentSilentSince: part20.impFields.agentSilentSince,
};
