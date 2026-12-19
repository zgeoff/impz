import type { GrantScope } from '@impz/api';

// A scope's owner and repo names are compared without case, as GitHub reads them, and its names
// sorted.
export function isSameGrantScope(
  left: Readonly<GrantScope> | null,
  right: Readonly<GrantScope> | null,
): boolean {
  return left === null || right === null
    ? left === right
    : left.kind === right.kind &&
        left.owner.toLowerCase() === right.owner.toLowerCase() &&
        JSON.stringify(normalizeRepositories(left)) ===
          JSON.stringify(normalizeRepositories(right));
}

function normalizeRepositories(scope: Readonly<GrantScope>): string | string[] {
  return scope.repositories === 'all'
    ? 'all'
    : scope.repositories.map((name) => name.toLowerCase()).toSorted();
}
