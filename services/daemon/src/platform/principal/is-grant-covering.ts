import { hasScope } from '@impz/api';
import type { AccessGrant, PrincipalId, Selector } from '@impz/api';

// A caller mints a grant only when one of its own grants covers it.
export function isGrantCovering(
  own: Readonly<AccessGrant>,
  minted: Readonly<AccessGrant>,
): boolean {
  if (!hasScope(own.scope, minted.scope)) {
    return false;
  }

  if (own.on === 'all') {
    return true;
  }

  if (own.on === 'self' || minted.on === 'all' || minted.on === 'self') {
    return own.on === minted.on;
  }

  return isSelectorCovering(own.on, minted.on);
}

function isSelectorCovering(own: Readonly<Selector>, minted: Readonly<Selector>): boolean {
  return (
    isProjectsCovering(own, minted) &&
    (own.owners === undefined ||
      (minted.owners !== undefined && isOwnersSubset(minted.owners, own.owners))) &&
    (own.labels === undefined ||
      (minted.labels !== undefined &&
        Object.entries(own.labels).every(([key, value]) => minted.labels?.[key] === value))) &&
    (own.names === undefined ||
      (minted.names !== undefined &&
        minted.names.every((glob) => own.names?.includes(glob) === true)))
  );
}

// `names` with no `projects` reaches only imps with no project, so minted may list no project but '-'.
function isProjectsCovering(own: Readonly<Selector>, minted: Readonly<Selector>): boolean {
  if (own.projects !== undefined) {
    const allowed = own.projects;

    return (
      minted.projects !== undefined && minted.projects.every((project) => allowed.includes(project))
    );
  }

  return (
    own.names === undefined ||
    minted.projects === undefined ||
    minted.projects.every((each) => each === '-')
  );
}

function isOwnersSubset(inner: readonly PrincipalId[], outer: readonly PrincipalId[]): boolean {
  return inner.every((owner) =>
    outer.some((each) => each.iss === owner.iss && each.sub === owner.sub),
  );
}
