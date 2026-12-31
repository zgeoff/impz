import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part10 } from './leases/public';
import { PUBLIC as part13 } from './sessions/public';
import { PUBLIC as part18 } from './watchdog/public';

export const partFields = {
  inner: part3.impFields.inner,
  leases: part10.impFields.leases,
  sessions: part13.impFields.sessions,
  agentSilentSince: part18.impFields.agentSilentSince,
};
