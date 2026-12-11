# 0004: Store each GitHub App role as a separate secret

- Date: 2026-12-10
- Decided by: the owner
- Status: decided

## Decision

The owner stores each GitHub App role as a separate `github-app` secret with its own copy of the
App's private key. The owner sets the role's permissions in the secret. If the owner leaves
permissions unspecified, the role uses all permissions available to the App installation. On each
grant, the caller selects which repositories the grant's tokens cover.

## Why

- The owner can reuse a role across runs that need the same permissions for different repositories.
- A caller with delegated grant authority can grant access only to the named secrets. impd checks
  secret names without comparing permission sets.
- Callers can grant a role without knowing GitHub's permission names.

## Rejected alternatives

| Option                                                   | Why not                                                                                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Set permissions on each grant.                           | Callers would need to supply GitHub permissions, and impd would have to compare permission sets when checking delegated authority.      |
| Use a separate GitHub App or installation for each role. | The owner would have more Apps or installations to manage, and callers would still need to select repositories for each grant.          |
| Use a path filter to limit repository access.            | GitHub serves GraphQL queries for every repository at the same endpoint, so a path filter cannot tell which repository a query targets. |
