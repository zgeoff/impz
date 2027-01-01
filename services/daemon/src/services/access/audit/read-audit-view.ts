import type { LiveCredential } from '../../../api/types';
import type { CheckedImp } from '../types';
import { readAuditFilter } from './read-audit-filter';
import { requireAuditImp } from './require-audit-imp';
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
): Promise<AuditView> {
  const imp = await requireAuditImp(imps, sight, name, true);
  const isVisible = await readAuditFilter(imps, sight, name);

  return { imp, isVisible };
}
