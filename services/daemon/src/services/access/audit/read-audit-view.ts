import type { LiveCredential } from '../../../api/types';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { CheckedImp } from '../types';
import { readAuditFilter } from './read-audit-filter';
import { readAuditImp } from './read-audit-imp';
import type { AuditImps, AuditedImpRef } from './types';

interface AuditView {
  readonly imp: CheckedImp | null;

  // null when the caller may see every row
  readonly isVisible: ((imp: AuditedImpRef) => boolean) | null;
}

// The imp that an audit list is about, and which rows of the list the caller may see. A name that
// has no imp is NOT_FOUND.
export async function readAuditView(
  imps: AuditImps,
  sight: LiveCredential,
  name: string | undefined,
): Promise<AuditView | Refused> {
  const imp = await readAuditImp(imps, sight, name, true);

  if (isRefused(imp)) {
    return imp;
  }

  const isVisible = await readAuditFilter(imps, sight, name);

  return { imp, isVisible };
}
