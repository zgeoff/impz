# mcp-service-client

A program with no person present, such as an agent, signs in to impd's public MCP route as a service
client, and uses imps as MCP tools. impd's service-clients file limits which imps the client
reaches, and the client's scope limits which tools it sees.

## Sub-features

- Run `doctor` to check that the client signs in with the `client_credentials` grant.
- As a `manage` client, run `mcp tools` to see every tool and which ones are read-only. A `read`
  client sees only the read tools. No launch target has a `read` client, so include that check in
  `--not-reached`. When your task names prod, follow [On prod](prod.md) to check the read tools
  there.
- Use `imp_list` and `imp_list_images` to see computers and images. Pass a reference from `imp_list`
  to `imp_inspect` to see addresses.
- Create and destroy imps named `wv-mcp-*`. For any other imp, even one that exists, impd answers
  `NOT_FOUND` and leaves the imp out of every list.
- Use a real VM to run commands, edit files and check restored contents. See
  [exec-and-files](feature-exec-and-files.md) and
  [checkpoints-and-forks](feature-checkpoints-and-forks.md).

## How a user reaches it

- An MCP client on the route at the run's `mcp` endpoint, which `bun verify mcp` signs in to as the
  run's service client.

## How to drive it

```wringer
bun verify action create-imp --name wv-outside
bun verify mcp tools
bun verify mcp call imp_create --args '{"name":"wv-mcp-svc","image":"tiny"}'
bun verify mcp call imp_list
bun verify mcp call imp_sleep --args '{"imp":"wv-outside"}'
bun verify mcp call imp_destroy --args '{"imp":"wv-mcp-svc"}'
```

- Check that `imp_list` includes `wv-mcp-svc` and omits `wv-outside`. Confirm that `wv-outside`
  exists with `imps list`.
- End with `bun verify action destroy-imp --name wv-outside`.

## Gotchas

- `NOT_FOUND` on an imp you named `wv-mcp-*` means it does not exist. On any other name, it is the
  scope.
