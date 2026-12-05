import type { PrincipalId } from '@impz/api';

const ROOT_PRINCIPAL = 'root';
const IMPD_PRINCIPAL = 'impd';

// A caller's principal string from before grants, as the design's principal ID. Impd's own work has
// no principal ID. A service client's principal already carries its `service:` prefix; any other
// string with no known prefix is taken as a service client's name.
export function toPrincipalId(callerPrincipal: string, hostId: string): PrincipalId | null {
  const sub = toPrincipalSub(callerPrincipal);

  return sub === null ? null : { iss: `host:${hostId}`, sub };
}

// The `sub` of toPrincipalId, for a caller that has no host ID at hand. A `sub` maps to itself, so
// a string stored before principals had IDs and one stored since name the same principal alike.
export function toPrincipalSub(callerPrincipal: string): string | null {
  if (callerPrincipal === IMPD_PRINCIPAL) {
    return null;
  }

  if (callerPrincipal === ROOT_PRINCIPAL) {
    return 'token:root';
  }

  if (callerPrincipal.startsWith('key:')) {
    return `ssh:${callerPrincipal.slice('key:'.length)}`;
  }

  if (callerPrincipal.startsWith('tailnet-user:')) {
    return `tailnet:${callerPrincipal.slice('tailnet-user:'.length)}`;
  }

  if (
    callerPrincipal.startsWith('service:') ||
    callerPrincipal.startsWith('tailnet:') ||
    callerPrincipal.startsWith('token:') ||
    callerPrincipal.startsWith('grant:') ||
    callerPrincipal.startsWith('ssh:')
  ) {
    return callerPrincipal;
  }

  return `service:${callerPrincipal}`;
}
