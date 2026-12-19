import type { Grant, GrantFilter } from '@impz/api';

interface GrantLists {
  readonly grants: string[];
  readonly filteredGrants: { readonly secret: string; readonly filter: GrantFilter }[];
}

// The two lists that an impd from before scopes reads. A grant with a scope is in neither, so that
// impd drops it instead of granting the whole installation. Nor is a github-app grant with no
// scope, which a target's secret of the same name and another kind would take.
export function collectGrantLists(
  grants: readonly Grant[],
  githubAppSecrets: ReadonlySet<string>,
): GrantLists {
  const unscoped = grants.filter(
    (grant) => grant.scope === null && !githubAppSecrets.has(grant.secret),
  );

  return {
    grants: unscoped.filter((grant) => grant.filter === null).map((grant) => grant.secret),
    filteredGrants: unscoped.flatMap((grant) =>
      grant.filter === null ? [] : [{ secret: grant.secret, filter: grant.filter }],
    ),
  };
}
