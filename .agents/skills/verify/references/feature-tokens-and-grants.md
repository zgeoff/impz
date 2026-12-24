# tokens-and-grants

An operator makes an API token for a person or a program. A token's grants limit what it may do and
which imps it sees: an imp outside its grants answers as if it did not exist.

## Sub-features

- make and delete: `impz tokens create <name>` prints the token once, with its secret in the
  `secret` field, and impd keeps only its hash. `impz tokens list` lists the tokens, and
  `impz tokens remove` deletes one.
- grants: a token made with grants, such as `exec` on the imps named `wv-api`, lists only those
  imps, and impd answers `NOT_FOUND` for any other.
- scope and patterns: `--scope` with `--imps <pattern>` is the older way to limit a token.
- whoami: `impz tokens whoami` names the token the CLI holds and its grants, such as the root token
  with `manage:all`.
- SSH keys: not covered by this map.

## How a user reaches it

- The CLI, in the `shell` terminal program, with the root token.
- The `try-token-grants` action, which makes the token `wv-grants`, uses it, and deletes it through
  the API.

## How to drive it

```wringer
bun verify action create-imp --name wv-api
bun verify action create-imp --name wv-grant-out
bun verify action try-token-grants --covered wv-api --outside wv-grant-out
bun verify terminal start shell
bun verify terminal type --text 'impz tokens list --human'
bun verify terminal press enter
```

- In the action's `data`, see the token's grant, the imps it listed, and what impd answered for the
  imp outside its grants. Then see `impz tokens list` without the token `wv-grants`.
- Type `impz tokens whoami`, and see the token `shell` signs in with.
- End with `destroy-imp` on both imps.

## Gotchas

- Run no `impz tokens create` in `shell`: the screen would keep the secret as evidence.
