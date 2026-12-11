# 0004: Store each GitHub App role as a separate secret

- Date: 2026-12-10
- Decided by: the owner
- Status: decided

## Decision

The owner stores each GitHub App role as a separate `github-app` secret with its own copy of the
App's private key. The owner sets the role's permissions in the secret. If the owner omits
permissions, the tokens carry all permissions available to the App installation. For each grant, the
caller chooses which repositories the tokens can access.

See
[how impd mints GitHub App tokens](../architecture/network/guest-credentials.md#token-renewal-and-revocation).

## Why

- The owner can reuse a role across runs that need the same permissions for different repositories.
- A caller with delegated grant authority can grant access only to secrets named in the delegation.
  impd checks secret names without comparing permission sets.
- Callers can grant a role without knowing GitHub's permission names.

## Rejected alternatives

| Option                                                   | Why not                                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Set permissions on each grant.                           | Callers would need to supply GitHub permissions, and impd would have to compare permission sets when checking delegated authority. |
| Use a separate GitHub App or installation for each role. | The owner would have more Apps or installations to manage, and callers would still need to select repositories for each grant.     |
| Use a path filter to limit repository access.            | Callers use the same GitHub GraphQL endpoint for every repository, so they cannot identify the target repository from the path.    |
