import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part8 } from './leases/public';
import { PUBLIC as part10 } from './sessions/public';

export const partFields = {
  inner: part3.impFields.inner,
  leases: part8.impFields.leases,
  sessions: part10.impFields.sessions,
};
