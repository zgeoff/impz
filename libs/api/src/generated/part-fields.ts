import { PUBLIC as part5 } from './guest-activity/public';
import { PUBLIC as part12 } from './leases/public';
import { PUBLIC as part17 } from './sessions/public';
import { PUBLIC as part23 } from './watchdog/public';

export const partFields = {
  inner: part5.impFields.inner,
  leases: part12.impFields.leases,
  sessions: part17.impFields.sessions,
  agentSilentSince: part23.impFields.agentSilentSince,
};
