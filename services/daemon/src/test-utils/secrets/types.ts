import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { Grants } from '../../services/secrets-and-grants/grants/types';

export interface GrantHost {
  readonly db: LoggedDatabase;

  // left out by a test that boots no secrets service
  readonly secrets?: Grants;
}
