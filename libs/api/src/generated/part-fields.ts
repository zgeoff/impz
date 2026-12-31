import { PUBLIC as part8 } from './guest-activity/public';
import { PUBLIC as part15 } from './leases/public';
import { PUBLIC as part17 } from './moves/public';
import { PUBLIC as part20 } from './public-exposure/public';
import { PUBLIC as part22 } from './sessions/public';
import { PUBLIC as part26 } from './telemetry/public';
import { PUBLIC as part29 } from './watchdog/public';

export const partFields = {
  inner: part8.impFields.inner,
  leases: part15.impFields.leases,
  move: part17.impFields.move,
  public: part20.impFields.public,
  sessions: part22.impFields.sessions,
  resources: part26.impFields.resources,
  agentSilentSince: part29.impFields.agentSilentSince,
  keptMemory: part29.impFields.keptMemory,
};
