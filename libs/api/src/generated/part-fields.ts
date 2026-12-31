import { PUBLIC as part4 } from './guest-activity/public';
import { PUBLIC as part11 } from './leases/public';
import { PUBLIC as part15 } from './sessions/public';
import { PUBLIC as part21 } from './watchdog/public';

export const partFields = {
  inner: part4.impFields.inner,
  leases: part11.impFields.leases,
  sessions: part15.impFields.sessions,
  agentSilentSince: part21.impFields.agentSilentSince,
};
