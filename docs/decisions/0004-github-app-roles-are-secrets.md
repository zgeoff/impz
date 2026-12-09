# 0004: A GitHub App role is a secret, and a grant names only repos

- Date: 2026-12-10
- Decided by: the owner
- Status: decided

## Decision

Each `github-app` secret holds the permission set of one role, such as a read role and a build role,
each with its own copy of the App's private key. A grant of the secret carries only the list of
repos its tokens cover, and never a permission set. To give a step another set of permissions, the
owner adds a secret.

## Why

- The steps an agent runs need few permission sets and many repo lists. A recipe picks a role once,
  and each run picks its repos.
- A token's right to grant is given per secret name, so it already caps the permissions that token
  can hand out. A permission set on the grant would need a comparison of permission maps wherever a
  narrower right is checked.
- No grant in impd's API carries a map of GitHub's permission names, so a caller that grants a
  secret needs to know nothing about GitHub's permissions.

## Rejected alternatives

| Option                                        | Why not                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| a permission set on each grant                | each caller carries GitHub's permission map, and every check of a narrower grant right compares maps          |
| one GitHub App, or one installation, per role | each new role means an App to register and install on every account, and each grant still needs its repo list |
| a path filter on each grant                   | a filter can't narrow `/graphql`, which takes every repo's queries on one path                                |

## Consequences

- Rotating the App's key means a `--replace` of each role's secret.
- Changing a role's permission set is a rebind, which drops every grant of that secret
  ([rotate or rebind](../guides/connectors.md#rotate-or-rebind)).
