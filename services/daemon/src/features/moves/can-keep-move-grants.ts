import type { GrantFilter } from '@impz/api';
import type { ScopedGrantRow } from '../../platform/db/list-scoped-grants';
import { pickScopeForGrant } from '../../platform/db/pick-scope-for-grant';
import type { ScopedGrant } from '../../platform/secrets/scoped-grant-schema';
import type { MoveHeader } from './move-header';

type Offered = Pick<MoveHeader['imp'], 'grants' | 'filteredGrants' | 'scopedGrants'>;

export function canKeepMoveGrants(
  offered: Offered,
  current: Pick<Offered, 'grants' | 'filteredGrants'>,
  apps: readonly ScopedGrantRow[],
): boolean {
  return (
    offered.grants.every((secret) => current.grants.includes(secret)) &&
    offered.filteredGrants.every(
      (grant) =>
        current.grants.includes(grant.secret) ||
        current.filteredGrants.some(
          (live) => live.secret === grant.secret && isFilterCovered(grant.filter, live.filter),
        ),
    ) &&
    offered.scopedGrants.every((grant) =>
      apps.some((app) => app.secretName === grant.secret && isAppCovered(grant, app)),
    )
  );
}

function isFilterCovered(offered: GrantFilter | null, current: GrantFilter | null): boolean {
  const methods = current?.methods;
  const paths = current?.paths;

  return (
    (methods === undefined ||
      offered?.methods?.every((method) => methods.includes(method)) === true) &&
    (paths === undefined || offered?.paths?.every((path) => isPathCovered(path, paths)) === true)
  );
}

function isPathCovered(path: string, patterns: readonly string[]): boolean {
  const offered = path.split('/');
  const rest = offered.at(-1) === '**';
  const fixed = rest ? offered.slice(0, -1) : offered;

  const candidates = patterns
    .map((pattern) => pattern.split('/'))
    .filter((pattern) => {
      for (const [index, segment] of fixed.entries()) {
        const current = pattern[index];

        if (current === '**') {
          return true;
        }

        if (current !== segment && !(current === '*' && segment !== '')) {
          return false;
        }
      }

      return true;
    });

  if (candidates.some((pattern) => pattern.length <= fixed.length && pattern.at(-1) === '**')) {
    return true;
  }

  if (!rest) {
    return candidates.some(
      (pattern) => pattern.length === fixed.length || pattern[fixed.length] === '**',
    );
  }

  return isSuffixCovered(candidates, fixed.length);
}

// After a rest wildcard, every suffix can end here or continue with an empty or
// nonempty segment. Only a wildcard covers arbitrary nonempty segments.
function isSuffixCovered(patterns: readonly (readonly string[])[], depth: number): boolean {
  if (patterns.some((pattern) => pattern[depth] === '**')) {
    return true;
  }

  if (depth > 1 && !patterns.some((pattern) => pattern.length === depth)) {
    return false;
  }

  const empty = patterns.filter((pattern) => pattern[depth] === '');
  const nonempty = patterns.filter((pattern) => pattern[depth] === '*');

  return (
    empty.length > 0 &&
    nonempty.length > 0 &&
    isSuffixCovered(empty, depth + 1) &&
    isSuffixCovered(nonempty, depth + 1)
  );
}

function isAppCovered(offered: ScopedGrant, current: Readonly<ScopedGrantRow>): boolean {
  const scope = offered.scope;

  if (
    scope === null ||
    scope.owner.toLowerCase() !== current.scope.owner.toLowerCase() ||
    !isFilterCovered(offered.filter, current.filter)
  ) {
    return false;
  }

  const binding = pickScopeForGrant(
    { kind: 'github-app', githubApp: current.githubApp },
    { scope, binding: offered },
  );

  if (binding.kind !== 'picked') {
    return false;
  }

  const repositories = current.scope.repositories;

  if (repositories !== 'all') {
    const names = new Set(repositories.map((name) => name.toLowerCase()));

    if (
      scope.repositories === 'all' ||
      !scope.repositories.every((name) => names.has(name.toLowerCase()))
    ) {
      return false;
    }
  }

  const pins = new Map(offered.repoPins?.map((pin) => [pin.name, pin.id]));

  const allowed =
    scope.repositories === 'all'
      ? null
      : new Set(
          scope.repositories.map((name) => `${scope.owner.toLowerCase()}/${name.toLowerCase()}`),
        );

  return (current.repoPins ?? []).every(
    (pin) =>
      allowed?.has(pin.name.toLowerCase()) === false || pins.get(pin.name.toLowerCase()) === pin.id,
  );
}
