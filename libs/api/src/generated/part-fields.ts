import { PUBLIC as part7 } from './guest-activity/public';
import { PUBLIC as part14 } from './leases/public';
import { PUBLIC as part19 } from './public-exposure/public';
import { PUBLIC as part21 } from './sessions/public';
import { PUBLIC as part28 } from './watchdog/public';

export const partFields = {
  inner: part7.impFields.inner,
  leases: part14.impFields.leases,
  public: part19.impFields.public,
  sessions: part21.impFields.sessions,
  agentSilentSince: part28.impFields.agentSilentSince,
  keptMemory: part28.impFields.keptMemory,
};
