import { PUBLIC as part3 } from './guest-activity/public';
import { PUBLIC as part7 } from './leases/public';
import { PUBLIC as part9 } from './sessions/public';

export const partFields = {
  inner: part3.impFields.inner,
  leases: part7.impFields.leases,
  sessions: part9.impFields.sessions,
};
