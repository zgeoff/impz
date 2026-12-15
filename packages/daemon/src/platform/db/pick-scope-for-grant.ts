import type { GithubAppConfig, GrantScope, SecretKind } from '@impz/api';

// The github-app binding that a restored grant was made under
export interface GrantBinding {
  readonly clientId: string;
  readonly installationId: string;
  readonly permissions: Readonly<Record<string, string>> | null;
}

export type ScopeRefusal =
  | { readonly kind: 'binding-changed' }
  | { readonly kind: 'scope-missing' }
  | { readonly kind: 'scope-kind'; readonly secretKind: SecretKind; readonly scopeKind: string };

interface ScopedSecret {
  readonly kind: SecretKind;
  readonly githubApp: GithubAppConfig | null;
}

interface ScopeRequest {
  readonly scope?: GrantScope | undefined;
  readonly binding?: Readonly<GrantBinding> | undefined;

  // a restore of a grant from before scopes: a github-app secret then gets every repo
  readonly isUnscopedRestore?: boolean | undefined;
}

const ALL_REPOS: GrantScope = { kind: 'github-app', repositories: 'all' };

// A github-app secret needs a scope, and no other kind takes one.
export function pickScopeForGrant(
  secret: Readonly<ScopedSecret>,
  request: Readonly<ScopeRequest>,
): { readonly kind: 'picked'; readonly scope: GrantScope | null } | ScopeRefusal {
  const scope =
    request.scope ??
    (request.isUnscopedRestore === true && secret.kind === 'github-app' ? ALL_REPOS : undefined);

  if (scope === undefined) {
    return secret.kind === 'github-app'
      ? { kind: 'scope-missing' }
      : { kind: 'picked', scope: null };
  }

  if (scope.kind !== secret.kind) {
    return { kind: 'scope-kind', secretKind: secret.kind, scopeKind: scope.kind };
  }

  if (request.binding !== undefined && !isSameBinding(secret.githubApp, request.binding)) {
    return { kind: 'binding-changed' };
  }

  return { kind: 'picked', scope };
}

function isSameBinding(
  secret: Readonly<GithubAppConfig> | null,
  binding: Readonly<GrantBinding>,
): boolean {
  if (secret === null) {
    return false;
  }

  // a secret without a permission set has every permission the App has, which no set equals
  return (
    secret.clientId === binding.clientId &&
    secret.installationId === binding.installationId &&
    (secret.permissions === undefined) === (binding.permissions === null) &&
    JSON.stringify(sortPermissions(secret.permissions)) ===
      JSON.stringify(sortPermissions(binding.permissions))
  );
}

function sortPermissions(
  permissions: Readonly<Record<string, string>> | null | undefined,
): [string, string][] {
  return Object.entries(permissions ?? {}).toSorted(([left], [right]) => left.localeCompare(right));
}
