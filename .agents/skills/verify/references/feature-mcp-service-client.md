# mcp-service-client

A program with no person present, such as an agent, signs in to impd's public MCP route as a service
client, and uses imps as MCP tools. impd's service-clients file limits which imps the client
reaches, and the client's scope limits which tools it sees.

## Sub-features

- sign-in: the client signs in with the `client_credentials` grant. `doctor` checks it.
- tools: `mcp tools` lists every tool to a `manage` client, each marked whether it reads. A `read`
  client sees only the read tools. No launch target has a `read` client, so name it in
  `--not-reached`, and see it on prod when your task names prod, as [On prod](prod.md) says.
- reads: `imp_list`, `imp_image_list` and `imp_event_list` list the imps, images and events in the
  client's reach. Called with no cursor, `imp_event_list` gives each imp as it is now, so it lists
  nothing while no imp in reach exists.
- scope: the client creates and destroys imps named `wv-mcp-*`. impd answers `NOT_FOUND` for any
  other imp, even one that exists, and leaves it out of every list.
- files, exec and checkpoints over MCP need a real VM: see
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
bun verify mcp call imp_sleep --args '{"name":"wv-outside"}'
bun verify mcp call imp_destroy --args '{"name":"wv-mcp-svc"}'
```

- See `imp_list` hold `wv-mcp-svc` and leave out `wv-outside`, which `imps list` shows exists.
- End with `bun verify action destroy-imp --name wv-outside`.

## Gotchas

- `NOT_FOUND` on an imp you named `wv-mcp-*` means it does not exist. On any other name, it is the
  scope.
