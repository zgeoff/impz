# MCP server

To give a coding agent imps as tools, add `impz mcp` to the agent with a scoped token
([add it to an agent](#add-it-to-an-agent)), use [HTTP](#http) for an agent on another machine, and
turn on the [public route](#public-route) for one outside the tailnet.

`impz mcp` gives a coding agent imps as tools. The agent can create an imp, run a test suite in it,
checkpoint before a risky change, fork to try two fixes, and destroy what it does not need. The
server speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio. It reaches
impd as the rest of the CLI does: the current saved host, `--host`, or `IMP_URL` and `IMP_TOKEN`
([configuration](./configuration.md)).

impd also serves the same tools over HTTP at `/mcp`, for an agent on another machine. See
[HTTP](#http).

## Add it to an agent

The server needs a guard, which sets the imps it may touch. Give the agent a prefix of its own:

```sh
claude mcp add imp -- impz mcp --prefix agent-
```

| Flag              | The tools may touch                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `--prefix agent-` | imps named `agent-…`, in any project; a create without a name gets `agent-` and 8 more             |
| `--allow a,b`     | the imps `a` and `b`, each an ID, a name or `project/name`; adds to `--prefix` when both are given |
| `--all`           | every imp on impd; it cannot be combined with the other two                                        |

A fork that names no project sits in its source's project, and the guard checks that project and the
fork's name, so `--allow shop/pr-143` lets `imp_fork` make `shop/pr-143` from `shop/pr-142`.

`impz mcp` with no guard exits 2. A prefix must start a valid imp name and be at most 23 characters,
so a generated name fits in 31.

The guard stops mistakes, such as an agent that destroys the wrong imp. It is not a security
boundary: an agent that can read `~/.config/impz/config.json` or `IMP_TOKEN` can call impd without
the server. The boundary is the token's scope, which impd enforces. Run `impz mcp` with a
[scoped token](./tokens.md#mcp), such as `manage` on `agent-*`, to limit what the agent can do.

## Tools

| Tool                    | What it does                                                                                                       | Hints       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------- |
| `imp_list`              | the imps inside the guard, with their state                                                                        | read-only   |
| `imp_create`            | create and boot an imp (name, project, labels, image, vcpus, memoryMib, httpPort)                                  |             |
| `imp_destroy`           | delete an imp, its disk and its checkpoints                                                                        | destructive |
| `imp_sleep`             | put an imp to sleep; the next use wakes it                                                                         | idempotent  |
| `imp_url`               | the imp's local and tailnet URLs                                                                                   | read-only   |
| `imp_fork`              | a new imp from another's disk or checkpoint, or with `memory`, a running imp's memory; names grants it did not get | destructive |
| `imp_image_list`        | every image on the host, which `imp_create` can boot                                                               | read-only   |
| `imp_exec`              | run a command to its exit, with capped output and a timeout                                                        | destructive |
| `imp_read_file`         | read a file, as UTF-8 or base64, up to `maxBytes`                                                                  | read-only   |
| `imp_write_file`        | replace a file whole, through a temp file and a rename                                                             | destructive |
| `imp_checkpoint`        | save the imp's disk, with an optional label                                                                        |             |
| `imp_checkpoint_list`   | the imp's checkpoints                                                                                              | read-only   |
| `imp_restore`           | put the disk back to a checkpoint; later writes and memory are lost                                                | destructive |
| `imp_checkpoint_delete` | delete one checkpoint                                                                                              | destructive |
| `imp_event_list`        | what happened to the imps since a cursor, one page per call                                                        | read-only   |

Each result carries the data twice: as `structuredContent`, and as the same JSON in a text block. A
failed call (impd's `NOT_FOUND`, a guard refusal, bad arguments) is a result with `isError: true`,
its text led by the code. An unknown tool name is a protocol error (`-32602`).

No tool reads or writes a file on the host. A sleeping imp wakes and a stopped one boots on the
first exec or file call, as for `impz exec`.

## Exec

`imp_exec` takes `command`, run as `/bin/sh -c COMMAND`, or `argv`, run as it is. Give one of the
two. It waits for the exit and returns the exit code (or the signal), stdout and stderr. A non-zero
exit is a normal result, not a tool error.

- **Output.** Each stream keeps at most `maxOutputBytes` (default 64 KiB, at most 256 KiB): the
  first 8 KiB and the last bytes, with a `[... N bytes dropped ...]` marker between. The command is
  read to its end; only the middle is dropped. The cut never splits a UTF-8 character; invalid UTF-8
  becomes U+FFFD.
- **Timeout.** `timeoutSeconds` (default 120, at most 1800) counts from the call, so a wake is
  inside it. At the timeout the command's process group gets SIGTERM, and 2 s later SIGKILL goes to
  whatever is left of the group, and the result has `timedOut: true`. Closing the exec socket alone
  would send only SIGHUP, which `nohup` ignores. While the command itself runs, the exec session
  carries both signals. When the command exits on SIGTERM, the imp's agent kills the rest of the
  group (a `nohup` child that ignores SIGTERM, say) at the end of the 2 s, before it reports the
  exit. An imp whose agent predates protocol `0.8.0` cannot, and such a child keeps running; stop
  and start the imp to update its agent ([upgrade](./operations.md#upgrade)).
- **Cancel.** A `notifications/cancelled` for an exec stops the command the same way, and the
  request gets no response. When the client goes away (stdin closes), every exec still running is
  stopped before `impz mcp` exits.
- **Progress.** A call whose request has a `progressToken` gets `notifications/progress` every 15 s,
  so a client can keep a long call alive. A cancel stops them.

For a server, or a job that runs longer than the timeout, start it in the background and return at
once:

```sh
nohup npm test >/tmp/test.log 2>&1 &
```

Then read `/tmp/test.log` with later calls. Such a job is outside the call and the timeout does not
stop it: only a stop of the command that started it does. On an agent at protocol `0.11.0` or later,
that stop also reaches a child that left the process group with `setsid` or a double fork; such a
child gets no SIGTERM, only SIGKILL at the end of the 2 s. It does not reach a process that moved
itself to another cgroup (commands run as root unless the image says otherwise), or the containers
of a `dockerd` started from an exec
([exec cgroups](../architecture/isolation.md#workload-container)).

`require: ["broker"]` starts the command only once impd set the credential broker's variables and CA
bundle for this boot; otherwise the call fails with `PRECONDITION_FAILED` and nothing runs
([requiring the broker](./connectors.md#requiring-the-broker)).

`imp_exec` runs only in the imp's container. It has no way to run a command in the imp's agent, as
`impz exec --agent` does ([operations](./operations.md#a-broken-container)), and refuses an `outer`
field. The SDK's exec types leave it out too.

Only exec and the file tools stop on a cancel. A create, fork or restore that impd has started runs
to its end despite the cancel, so what it made exists afterwards: `imp_list` shows it.

## Files

`imp_read_file` and `imp_write_file` take an absolute path in the imp. The path goes to the command
as one argument, never into a shell string, so spaces, a leading dash or `$(…)` stay text. Both run
under a 60 s timeout.

- **Read.** `encoding` is `utf8` (default) or `base64`. A file that is not valid UTF-8 fails with a
  hint to read it as base64. A file larger than `maxBytes` (default 256 KiB, at most 1 MiB) fails
  rather than coming back cut; read a part of it with `imp_exec` (`head`, `tail`, `sed -n`).
- **Write.** At most 4 MiB. The parent directories are created. The content goes to a temp file in
  the same directory, which is then renamed over the path, so no reader sees half a file. A file
  that exists keeps its mode; a new one gets 0666 less the umask. A symlink at the path is followed
  (`readlink -f`), so the file it points to is written and the link stays. A directory at the path
  is refused. A write that fails in the guest (a read-only file system, a full disk) is an `isError`
  result with the command's stderr.

The commands (`head`, `mkdir`, `mktemp`, `stat -c`, `mv`) work in coreutils and in BusyBox, so the
file tools work in a minimal image too.

## Protocol

- Versions `2026-07-28`, which needs no handshake, and `2025-11-25`, `2025-06-18` and `2025-03-26`
  through `initialize`; a 2025-era client that asks for another gets `2025-11-25`. Tools are the
  only capability.
- One JSON-RPC message per line on stdio. stdout carries only JSON-RPC messages; `impz mcp` writes
  everything else to stderr.
- `initialize` returns `instructions` that hold the guard and the caller's tools, so the agent knows
  which imps it has and what it may do. A `read` or `exec` caller's instructions list what it lacks
  and the wider scope that adds it.

The server lives in `packages/mcp` (`@impz/mcp`), built on the MCP TypeScript SDK
(`@modelcontextprotocol/server`) and calling impd through `@impz/client`; `impz mcp` serves it on
stdio, and impd serves it at `/mcp`.

## HTTP

impd serves MCP's streamable HTTP transport at `/mcp`, on the API's address. A remote agent needs no
`impz` CLI:

```sh
claude mcp add --transport http imp https://imp.example.com/mcp \
  --header "Authorization: Bearer $(impz token new agent --scope manage --imps 'agent-*')"
```

- **Who calls.** A [scoped token](./tokens.md) as `Authorization: Bearer`, or a
  [tailnet identity](./tokens.md#tailnet-identity) with no token. The dashboard's cookie does not
  count. impd resolves the caller on every POST, and every tool call goes to the API as that caller,
  so the same scope, imp patterns and audit rows apply as for the CLI.
- **Browsers.** A request with `Sec-Fetch-Site` or `Origin` comes from a browser, and impd applies
  the [dashboard's rule](../architecture/access/authorization.md#caller-identity): `Sec-Fetch-Site`
  must be `same-origin`, or without it `Origin` must name impd's host and port. Any other such
  request gets 403 before impd looks at its token. A client that is not a browser sends neither
  header.
- **Tools by scope.** `tools/list` shows only the tools the caller's scope allows: `read` gets
  `imp_list`, `imp_url`, `imp_image_list`, `imp_checkpoint_list` and `imp_event_list`; `exec` adds
  `imp_sleep`, `imp_exec` and the file tools; `manage` gets them all. impd refuses the rest with
  `FORBIDDEN`.
- **The guard is the token's patterns.** No `--prefix` here. A create without a name works only for
  a caller with exactly one pattern of the form `prefix*`, and gets `prefix` and 8 more characters.
  Any other caller must name the imp, and gets a `GUARD` error that names its patterns. The patterns
  leave `imp_image_list` alone: it lists every image on the host
  ([imp patterns](./tokens.md#imp-patterns)).
- **Sessions.** A `2026-07-28` request carries everything it needs and opens no session. A 2025-era
  `initialize` returns an `Mcp-Session-Id`; send it on every later request. A session answers only
  the caller that opened it, and another caller gets 404. `DELETE /mcp` with the id ends a session.
  Each caller has at most 16 sessions and impd 256 in all; the least recently used idle session
  makes room, and when every session is busy, `initialize` gets 429. A session idle for an hour
  ends.
- **Restarts.** Sessions live in impd's memory. After a restart a request with an old id gets 404,
  and the client must `initialize` again, as the spec says.
- **Revocation.** Removing a token ends its sessions and its `2026-07-28` calls, and stops their
  execs as a cancel does; the next request with the token gets 401. A change to the tailnet ACL or
  to `IMP_TAILNET_IDENTITIES` applies to a tailnet identity on its next request, which impd resolves
  again: a new scope takes effect, or the request gets 401 once no rule matches. An exec that
  tailnet identity already has in flight runs on to its end.
- **Responses.** A client must accept both `application/json` and `text/event-stream`, as the spec
  says, or gets 406. A request in a 2025-era session gets an SSE stream: a tool call's progress
  notifications, then the response. A `2026-07-28` request gets one JSON response, or an SSE stream
  once it sends progress. impd sends an SSE comment every 5 s, so no idle timeout on the way ends a
  long call. A notification gets 202 with no body, and a cancelled call's stream ends with no
  response. In a 2025-era session a stream the client drops is no cancel: the call runs to its end,
  and its reply goes nowhere, so send `notifications/cancelled` to stop it. A `2026-07-28` call
  stops when its request is dropped.
- **No GET and no resume.** impd sends nothing outside a POST's own response, so `GET /mcp` gets 405
  and `Last-Event-ID` is not supported. A JSON array of messages gets 400.

Exec over HTTP runs inside impd: the tool takes an exec ticket as the CLI does, and the `/exec`
session is joined in process.

## Public route

An MCP client that signs in with OAuth, such as a hosted connector, cannot hold an imp token or
reach the tailnet. impd can serve it a second `/mcp` on a public origin, behind a TLS front the
operator runs. The route is off until `IMP_MCP_PUBLIC_URL` is set.

| Path                                                   | What it serves                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------------- |
| `/mcp`                                                 | the same tools as [HTTP](#http), for an OAuth access token alone |
| `/.well-known/oauth-protected-resource/mcp`            | protected resource metadata (RFC 9728), also at the root         |
| `/.well-known/oauth-authorization-server`              | authorization server metadata (RFC 8414)                         |
| `/oauth2/authorize`, `/oauth2/token`, `/oauth2/revoke` | authorization, the token endpoint, revocation (RFC 7009)         |
| `/login`, `/consent`                                   | the two sign-in pages                                            |
| `/enroll`                                              | the page that enrolls the owner's passkey                        |
| `/error`                                               | the page for a sign-in the server refuses to start               |

`/` answers as `/mcp`. Every other path gets the same 404, and a request whose `Host` is not the
origin's gets 403. The authorization server is the shared `@zgeoff/mcp-auth` package over impd's own
database, and it serves the pages it sends a browser to. The route follows the MCP authorization
spec of 2026-07-28: PKCE with S256, a resource indicator (RFC 8707) bound to `<origin>/mcp`, and
`iss` on the redirect that carries a code (RFC 9207). It has no dynamic registration and no client
ID metadata documents: the operator adds each client.

### Turn it on

1. Set `IMP_MCP_PUBLIC_URL` to the bare origin, such as `https://imp.example.com`. impd serves the
   route as plain HTTP on `IMP_MCP_PUBLIC_PORT` (default 7071)
   ([configuration](./configuration.md#public-mcp-route)).
2. Publish that port on the host's loopback only, beside 7070: `-p 127.0.0.1:7071:7071`. The deploy
   files do not publish it.
3. Point the TLS front at `http://127.0.0.1:7071` for the paths above, and send every other path a
   404, never to 7070. Keep the client's `Host`, and cache nothing.
4. Add the client with its redirect URI. The client ID prints on stdout; the client has no secret.

   ```sh
   impz oauth client add conn --redirect-uri https://client.example/oauth/callback
   ```

5. Enroll your passkey. The command prints a one-use token and the enroll page; open the page, enter
   the token, and let the browser make the passkey.

   ```sh
   impz oauth passkey enroll
   ```

6. In the client, give `https://imp.example.com/mcp` and the client ID.

impd accepts one identity on the route: an access token from a grant or from a
[service client](#service-clients). It refuses an imp token, the dashboard's cookie and a tailnet
identity, and never reads `X-Forwarded-*`, `Forwarded`, `CF-Connecting-IP` or `x-imp-peer`. Every
request comes through the front, so the limits count per route, client and grant, never per address.
impd logs no code, token or query.

### Sign in

1. The client opens authorization, which sends the browser to the login page. Sign in with your
   passkey.
2. On the consent page, check the client's name, where it returns and the scopes it asks for. Untick
   a scope to leave it out, name the imps the grant reaches, such as `agent-*`, or `*` for every
   imp, and approve.

Approve only a sign-in you started: anyone can open the login page for a client impd knows. Each imp
pattern is an imp name, or a prefix and a trailing `*`; the consent takes at most 32. An OAuth grant
grants and revokes no secrets.

`impz oauth passkey ls` lists the passkeys, `impz oauth passkey rm <id>` removes one, and
`impz oauth passkey reset` removes them all, with each sign-in in progress.

A grant that an imp token approved before impd 7 keeps the token's limits: it is never wider than
that token, and it ends with the token. impd checks it against the token on every request.

### Service clients

An agent with no person present, such as a CI job, signs in to the public route with the OAuth
`client_credentials` grant. List its clients in two files, which impd reads at start. Set
`IMP_MCP_SERVICE_TOKEN_FILE` and `IMP_MCP_SERVICE_CLIENTS_FILE` to their paths
([configuration](./configuration.md#public-mcp-route)). With neither set, impd serves no service
clients. With one, it refuses to start and names the other.

The token file is the `@zgeoff/mcp-auth` service-token file. Each client holds one or two secret
digests, and the scopes its token may carry. `resource` is `<origin>/mcp`.

```json
{
  "resource": "https://imp.example.com/mcp",
  "clients": {
    "ci-runner": { "scopes": ["read", "exec"], "secretDigests": ["<64 lowercase hex characters>"] }
  }
}
```

In the clients file, give the imps each client reaches. `imps` holds 1 to 32 patterns, as the
consent page takes them, and `*` reaches every imp, so write it where you mean it. `imps` is never
`null`.

```json
{ "clients": { "ci-runner": { "imps": ["ci-*"] } } }
```

A client in the token file but missing from the clients file gets 401 on `/mcp`.

To get a token, send the client's ID, `service:<name>`, and its secret in a `client_secret_basic`
header to `/oauth2/token` with `grant_type=client_credentials`. impd returns a 600-second access
token capped to the client's scopes. It acts with the highest scope its token holds, on the imps of
its entry. Like an OAuth grant, it grants and revokes no secrets. impd audits its calls with the
actor `service`.

To reload both files, restart impd in place: `podman exec imp-host pkill -HUP -x impd`. The restart
forgets every service client's access token, so each service client gets one 401 and asks for a new
token. To rotate a secret, add the new digest, restart, move the client to the new secret, then drop
the old digest and restart again. A client whose digest the file drops gets `invalid_client` on its
next token request.

### Tokens and revocation

| Credential    | Lifetime                                                                         |
| ------------- | -------------------------------------------------------------------------------- |
| access token  | 15 minutes; a service client's, 600 seconds                                      |
| refresh token | rotates on each use; a 30-day inactivity timeout, not an absolute grant lifetime |
| code          | 10 minutes, once                                                                 |
| sign-in       | 10 minutes; 3 wait for each client, and 16 in all                                |
| enroll token  | once                                                                             |

Tokens are opaque; impd keeps only their SHA-256. Each grant is one row, which holds the client, the
scopes, who approved it and the imps it reaches, with its tokens. A refresh answers with the scope
the grant holds, for the same resource.

`impz oauth client set` and `impz oauth client rm` take a client ID, or a name that one client
holds. A database from before impd 7 can hold two names that differ only in whitespace or control
characters; for those, they refuse the name and list the client IDs, so name the client by its ID.

A grant ends with `impz oauth grant rm <id>`, `impz oauth client rm`, the client's own revocation of
any of its tokens, or, for a grant an imp token approved, `impz token rm` of that token. Its
sessions end, its running commands stop as a cancel stops them, its unused exec tickets open
nothing, and its next request gets 401. A code works once.

An open stream checks its access token again every 10 minutes and ends when the token no longer
passes, so a revoke from another process, or an expired token, ends it within 10 minutes. Send a
long tool call with a fresh token.

A refresh token is strictly single use, with no grace window. A spent refresh token that comes again
ends its grant, so two refreshes of one token at once leave the client with no working token. Send
one refresh at a time. After a lost response or a reuse failure, sign in again.

The route takes bearer tokens alone. A token request that sends a DPoP proof gets a bearer token,
because impd checks no proof on `/mcp`, and a token bound to a key is refused there.

A restart ends the sign-ins in progress and their codes, not the grants.

### Limits

- 64 open requests. A tool call counts until its tool ends, even when its client goes. A dropped
  `2026-07-28` request stops its call, which counts until it has stopped; in a 2025-era session a
  dropped stream is no cancel, so send `notifications/cancelled` to stop a call. With every slot
  taken, a notification of at most 16 KiB and a session's `DELETE` still get through, 16 at a time,
  since they start no work.
- 16 sign-ins wait at once, and 3 for one client; 10 start per minute. The 5th failed passkey login
  ends its sign-in.
- 16 sessions per grant.

Past a limit, impd answers 429 with `Retry-After`. A form is at most 16 KiB, and an idle request
ends after 30 s, except on `/mcp`.

impd sees only the front's connection, never the client's address, so it cannot limit one source.
Client IDs are public: a flood that names a client can hold back that client's sign-ins, though
never a valid exchange or refresh. Rate limits by address belong at the front.
