import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { Principal } from '../../platform/principal/types';
import type { SshImp } from './ssh-connection-context';

// The imp a login resolved to, with the principal that logged in, so the imp's lock checks the
// login's credential is still live before a wake, a forward or an exec acts. A login with no
// principal, such as a test's, names none.
export function buildSshTarget(imp: SshImp, caller: Readonly<Principal> | undefined): ImpTarget {
  return { kind: 'resolved', imp, ...(caller !== undefined && { caller }) };
}
