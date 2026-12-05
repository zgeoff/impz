import type { Scope } from '@impz/api';
import type { ImpService } from '../imps/imps/imp-service';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';

// Whether decide() lets the principal act on the named imp at the scope. A name with no imp is
// checked as an imp in no project.
export async function readImpAllowed(
  imps: Pick<ImpService, 'readImpRecord'>,
  request: Readonly<{ principal: Readonly<Principal>; name: string; scope: Scope; now: number }>,
): Promise<boolean> {
  const record = await imps.readImpRecord(request.name);

  const imp = record === undefined ? buildUnknownImp(request.name) : toImpAttributes(record);

  return isImpVisible(request.principal, imp, request.scope, request.now);
}
