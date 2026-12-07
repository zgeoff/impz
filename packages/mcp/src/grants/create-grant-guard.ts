import { hasScope } from '@impz/api';
import type { AccessGrant } from '@impz/api';
import { GuardError, createPatternGuard } from '../imp-guard';
import type { ImpGuard } from '../imp-guard';

// A caller's grants as a guard. Only a grant that reaches `manage` can create an imp, so the new
// name comes from those grants, or from every grant when none reaches `manage`. An `'all'` grant
// limits nothing; any selector but names-only offers no new name.
export function createGrantGuard(grants: readonly AccessGrant[]): ImpGuard {
  const managing = grants.filter((grant) => hasScope(grant.scope, 'manage'));
  const namers = managing.length > 0 ? managing : grants;
  const creating = createGrantNaming(namers);
  const reaching = createGrantNaming(grants);

  return {
    isAllowed: () => true,
    isListed: () => true,
    require: () => {},
    pickNewName: creating.pickNewName,
    summary: reaching.summary,
  };
}

function createGrantNaming(
  grants: readonly AccessGrant[],
): Pick<ImpGuard, 'pickNewName' | 'summary'> {
  if (grants.some((grant) => grant.on === 'all')) {
    return createPatternGuard(null);
  }

  const selectors = grants.flatMap((grant) =>
    grant.on === 'all' || grant.on === 'self' ? [] : [grant.on],
  );

  const isNamesOnly = (selector: (typeof selectors)[number]): boolean =>
    selector.projects === undefined &&
    selector.owners === undefined &&
    selector.labels === undefined;

  if (selectors.length > 0 && selectors.every((selector) => isNamesOnly(selector))) {
    return createPatternGuard(selectors.flatMap((selector) => selector.names ?? []));
  }

  const summary = 'the imps its grants reach';

  return {
    pickNewName: () => {
      throw new GuardError(`this caller may touch only ${summary}, so give the new imp a name`);
    },
    summary,
  };
}
