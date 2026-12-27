import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

export function logSkipped(
  imp: ImpRecord,
  reports: readonly { readonly count: number; readonly what: string }[],
): void {
  for (const report of reports) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning('{count} {what} do not travel in a move over a set', {
        count: report.count,
        what: report.what,
      });
  }
}
