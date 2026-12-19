# 0004: Store each GitHub App role as a separate secret

- Date: 2026-12-10
- Updated: 2026-12-19
- Decided by: the owner
- Status: decided

## Decision

The owner stores each GitHub App role as a separate `github-app` secret with its own copy of the
App's private key and the role's permissions. When granting access through GitHub App tokens,
callers choose only which repositories the tokens can access, named with the account that owns them.
The secret pins no installation: impd finds the App's installation on that account. The owner uses a
separate secret for a step that needs different permissions.

See
[how impd mints GitHub App tokens](../architecture/network/guest-credentials.md#token-renewal-and-revocation).

## Why

- The owner can reuse a role across runs that need the same permissions for different repositories.
- A caller with delegated grant authority can grant access only to secrets named in the delegation.
  impd checks secret names without comparing permission sets.
- Callers can grant a role without knowing GitHub's permission names.
- One secret serves every account the App is installed on. A secret that pinned an installation
  would read a repository name in that installation's account, so a grant for another account's
  repository could reach a same-named repository in the pinned one.

## Rejected alternatives

| Option                                                   | Why not                                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Set permissions on each grant.                           | Callers would need to supply GitHub permissions, and impd would have to compare permission sets when checking delegated authority. |
| Use a separate GitHub App or installation for each role. | The owner would have more Apps or installations to manage, and callers would still need to select repositories for each grant.     |
| Use a path filter to limit repository access.            | Callers use the same GitHub GraphQL endpoint for every repository, so they cannot identify the target repository from the path.    |
