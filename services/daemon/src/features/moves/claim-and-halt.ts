import type { HeldRecord } from '../../core/turns/types';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ClaimToken } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { MoveClaims } from './move-claims';

interface ClaimAndHaltDeps {
  readonly db: ImpDatabase;
  readonly claims: Pick<MoveClaims, 'buildToken' | 'claimSource'>;
  readonly imps: {
    readonly requireMovable: (id: string) => Promise<void>;
    readonly haltImp: (
      imp: HeldRecord,
      reason: 'asked',
      options: Readonly<{ parentId: string; token: ClaimToken }>,
    ) => Promise<HeldRecord>;
  };
}

// Claims the imp for the start before it stops the imp, so no other call takes the imp in between.
// A stopped or sleeping imp stays as it is.
export async function claimAndHalt(
  deps: Readonly<ClaimAndHaltDeps>,
  imp: HeldRecord,
  options: Readonly<{ operationId: string; authorized: ImpTarget }>,
): Promise<HeldRecord> {
  const key = `starting/${options.operationId}`;

  await withImpTransaction(deps.db, (trx) =>
    deps.claims.claimSource(trx, imp, key, options.authorized),
  );

  await deps.imps.requireMovable(imp.id);

  if (imp.state === 'stopped' || imp.state === 'sleeping') {
    return imp;
  }

  return deps.imps.haltImp(imp, 'asked', {
    parentId: options.operationId,
    token: deps.claims.buildToken(key),
  });
}
