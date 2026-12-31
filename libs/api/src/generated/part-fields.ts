import { PUBLIC as part6 } from './guest-activity/public';
import { PUBLIC as part13 } from './leases/public';
import { PUBLIC as part18 } from './sessions/public';
import { PUBLIC as part24 } from './watchdog/public';

export const partFields = {
  inner: part6.impFields.inner,
  leases: part13.impFields.leases,
  sessions: part18.impFields.sessions,
  agentSilentSince: part24.impFields.agentSilentSince,
};
