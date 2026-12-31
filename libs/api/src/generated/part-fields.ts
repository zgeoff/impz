import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part9 } from './leases/public';
import { PUBLIC as part12 } from './sessions/public';
import { PUBLIC as part17 } from './watchdog/public';

export const partFields = {
  inner: part3.impFields.inner,
  leases: part9.impFields.leases,
  sessions: part12.impFields.sessions,
  agentSilentSince: part17.impFields.agentSilentSince,
};
