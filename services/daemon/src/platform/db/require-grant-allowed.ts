import { requireAllowed } from '../../services/access/principal/require-allowed';
import { readImpById } from './list-imps';
import type { ImpQueries } from './open-database';
import { toImpAttributes } from './to-imp-attributes';
import type { LiveCredential } from './types';

// Decides the grant again for the imp and secret as they are now, on the caller's grants as its row
// holds them now.
export async function requireGrantAllowed(
  db: ImpQueries,
  live: Readonly<LiveCredential> | undefined,
  impId: string,
  secret: Readonly<{ name: string; generation: string | null }>,
): Promise<void> {
  const imp = live === undefined ? undefined : await readImpById(db, impId);

  if (imp !== undefined) {
    requireAllowed(live, 'manage', {
      on: 'grant',
      imps: [toImpAttributes(imp)],
      secret,
    });
  }
}
