import { formatHostLabel } from '@impz/api';
import { ImpClashError } from './imp-clash-error';
import type { ImpQueries } from './open-database';
import { readImpsByLabel } from './read-imps-by-label';

interface LabelClaim {
  readonly project: string | null;
  readonly name: string;

  // the imp that claims the label already, which holds it without a clash
  readonly impId?: string;
}

// Throws when an imp other than the claimant holds the host label, as a clash on the name when it
// shares the claimant's project and name, and on the label otherwise.
export async function requireFreeHostLabel(
  db: ImpQueries,
  claim: Readonly<LabelClaim>,
): Promise<void> {
  const holders = await readImpsByLabel(db, formatHostLabel(claim));

  const holder = holders.find((each) => each.id !== claim.impId);

  if (holder === undefined) {
    return;
  }

  const isSameRef = holder.project === claim.project && holder.name === claim.name;
  const column = isSameRef ? 'name' : 'label';

  throw new ImpClashError(column, holder);
}
