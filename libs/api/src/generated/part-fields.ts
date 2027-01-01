import { PUBLIC as part8 } from './guest-activity/public';
import { PUBLIC as part16 } from './leases/public';
import { PUBLIC as part18 } from './moves/public';
import { PUBLIC as part21 } from './public-exposure/public';
import { PUBLIC as part23 } from './sessions/public';
import { PUBLIC as part27 } from './telemetry/public';
import { PUBLIC as part31 } from './watchdog/public';

export const partFields = {
  inner: part8.impFields.inner,
  leases: part16.impFields.leases,
  move: part18.impFields.move,
  public: part21.impFields.public,
  sessions: part23.impFields.sessions,
  resources: part27.impFields.resources,
  agentSilentSince: part31.impFields.agentSilentSince,
  keptMemory: part31.impFields.keptMemory,
};
