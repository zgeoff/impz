import type { PrincipalId } from '@impz/api';

const ROOT_PRINCIPAL = 'root';
const IMPD_PRINCIPAL = 'impd';

// A caller's principal string from before grants, as the design's principal ID. Impd's own work has
// no principal ID. A service client's principal already carries its `service:` prefix; any other
// string with no known prefix is taken as a service client's name.
export function toPrincipalId(callerPrincipal: string, hostId: string): PrincipalId | null {
  const iss = `host:${hostId}`;

  if (callerPrincipal === IMPD_PRINCIPAL) {
    return null;
  }

  if (callerPrincipal === ROOT_PRINCIPAL) {
    return { iss, sub: 'token:root' };
  }

  if (callerPrincipal.startsWith('key:')) {
    return { iss, sub: `ssh:${callerPrincipal.slice('key:'.length)}` };
  }

  if (callerPrincipal.startsWith('tailnet-user:')) {
    return { iss, sub: `tailnet:${callerPrincipal.slice('tailnet-user:'.length)}` };
  }

  if (
    callerPrincipal.startsWith('service:') ||
    callerPrincipal.startsWith('tailnet:') ||
    callerPrincipal.startsWith('token:') ||
    callerPrincipal.startsWith('grant:')
  ) {
    return { iss, sub: callerPrincipal };
  }

  return { iss, sub: `service:${callerPrincipal}` };
}
