import type { ImpDatabase } from '../../platform/db/open-database';
import type { Grants } from '../../services/secrets-and-grants/grants/types';

export interface GrantHost {
  readonly db: ImpDatabase;

  // left out by a test that boots no broker
  readonly broker?: { readonly grants: Grants };
}
