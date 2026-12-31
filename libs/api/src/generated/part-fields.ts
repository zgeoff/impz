import { PUBLIC as part5 } from './guest-activity/public';
import { PUBLIC as part12 } from './leases/public';
import { PUBLIC as part16 } from './sessions/public';
import { PUBLIC as part22 } from './watchdog/public';

export const partFields = {
  inner: part5.impFields.inner,
  leases: part12.impFields.leases,
  sessions: part16.impFields.sessions,
  agentSilentSince: part22.impFields.agentSilentSince,
};
