import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { collectSharedLabels } from './collect-shared-labels';

// Rows from before impd refused a shared label can still hold one. The host serves none of them at
// that label, so it says which imps do.
export async function warnSharedLabels(db: ImpDatabase): Promise<void> {
  const imps = await listImps(db);

  for (const shared of collectSharedLabels(imps)) {
    getImpdLogger('imps').warning(
      'imps {imps} share the host label {label}, so none is served at it; rename one',
      { imps: shared.imps.join(', '), label: shared.label },
    );
  }
}
