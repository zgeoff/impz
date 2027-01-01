import type { ImpRecord } from '../../../platform/db/list-imps';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import type { LiveCredential } from '../../../platform/db/types';
import { readAuditFilter } from './read-audit-filter';
import { requireAuditImp } from './require-audit-imp';

interface AuditImps {
  readonly readImpRecord: (name: string) => Promise<ImpRecord | undefined>;
  readonly listImpRecords: () => Promise<readonly ImpRecord[]>;
}

interface AuditView {
  readonly imp: ImpRecord | undefined;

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
  const imp = await requireAuditImp({ readImpRecord: imps.readImpRecord }, sight, name, true);
  const isVisible = await readAuditFilter({ imps }, sight, name);

  return { imp, isVisible };
}
