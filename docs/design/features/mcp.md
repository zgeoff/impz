# impz as tools for an agent

An agent connects to `/mcp` and gets tools to make an imp, run commands in it, edit its files and
save checkpoints. Each tool is one or more calls of the [public API](../core/public-api.md), made as
the caller. So a tool can do only what the caller could do without it, and no access rule is written
twice.

## The call

```text
imp_create { image: "ubuntu", name: "tidepool" }
  imp tidepool is running
imp_exec { imp: "tidepool", command: "make test", waitSeconds: 10 }
  still running after 10 s, command cmd_81; read it with imp_output
  <output-x7f2>…</output-x7f2>
```

Each way in has the same tools:

| Way in            | Who calls                                          | Which tools are listed                 |
| ----------------- | -------------------------------------------------- | -------------------------------------- |
| `/mcp` on the API | whoever has a token, or an address on the tailnet  | those of the highest scope they have   |
| the public port   | clients that signed in with OAuth, service clients | the same                               |
| `impz mcp`, stdio | a local agent; it runs in the CLI, outside impd    | all; the token still decides each call |

## What it asks for

```ts
// features/mcp
export interface McpDeps {
  // The published client as this caller, without leaving the process.
  readonly openClient: (caller: Caller) => ImpClient;
  readonly findCaller: Access['findCaller'];

  // the public address of this impd, for the 401 that starts an OAuth sign-in; null when it has none
  readonly publicOrigin: string | null;
  readonly nowMs: () => number;

  // aborts after that long
  readonly after: (ms: number) => Stop;
  readonly log: (message: string, error: unknown) => void;
}

export function createMcp(deps: McpDeps) {
  // sessions, commands and their output, shared by both listeners
  const transport: McpTransport = createHttpTransport(deps);

  const handle = async (request: Request, from: RequestFacts) => {
    // a browser's request whose origin isn't this one; a client that sends no origin passes
    if (isFromOtherPage(request)) {
      return new Response('a page on another origin may not call MCP', { status: 403 });
    }

    const caller = await deps.findCaller(from);

    return isRefused(caller) ? respondRefused(caller) : transport.respond(request, caller);
  };

  return {
    name: 'mcp',
    routes: [
      { path: '/mcp', on: ['api', 'public'], answersWithin: { hours: 1 }, handle, readWorkEnd },
      // a client that was given only the public address
      { path: '/', on: ['public'], answersWithin: { hours: 1 }, handle, readWorkEnd },
    ],
    open: async () => () => transport.close(), // each waiting tool answers, then each command ends
  } satisfies Feature & ApiPart;
}

export interface McpTransport {
  readonly respond: (request: Request, caller: Caller) => Promise<Response>;
  readonly close: () => Promise<void>;
}
```

- `openClient` serves the procedures and the routes of every part, through the API server's own
  code. So `openExec` works too: the route gets one end of a pair of
  [`RouteSocket`](../../../services/daemon/src/api/types.ts) in memory, and the client the other.
- The server checks and audits each call of this client as it does a call from outside. It sets
  `inProcess` in the `RequestFacts` to the caller that `openClient` was given, and no request can
  set it.
- `create-parts.ts` makes this feature last, and builds `openClient` from the list of all other
  parts, as it gives [the imps API](../core/features-and-wiring.md#the-list) its list. The feature
  calls it only while it answers a request.
- A refused caller gets 401. On the public listener the answer names `publicOrigin`, where an OAuth
  client learns how to sign in.
- The longest wait of a tool is 30 minutes, for a command, so the route declares one hour.

The feature asks nothing of the core, and has no table, hook, loop, procedure or stored work. The
tools live in `libs/mcp`, so the CLI serves the same ones.

## The tools

| Tools                                                                 | Calls                               | A cancel                              |
| --------------------------------------------------------------------- | ----------------------------------- | ------------------------------------- |
| `imp_list`, `imp_inspect`, `imp_list_images`, `imp_list_checkpoints`  | reads                               | ends it                               |
| `imp_create`, `imp_fork`, `imp_restore`                               | a change, then its operation        | ends the wait; the answer still comes |
| `imp_sleep`, `imp_destroy`, `imp_checkpoint`, `imp_delete_checkpoint` | the same                            | ends the wait                         |
| `operation_wait`                                                      | `operations.wait`                   | ends the wait                         |
| `imp_exec`                                                            | a command, as from any other client | kills the command's process group     |
| `imp_output`, `imp_stop`                                              | the kept output, after a check      | ends it                               |
| `imp_read`, `imp_edit`, `imp_write`                                   | commands with a fixed script        | ends it, and the old file stays       |

- **A change waits up to 50 s** in all, first with `waitSeconds: 25` and then on its operation. Many
  clients give up after a minute. After 50 s the tool answers with the operation's ID, and
  `operation_wait` goes on from there, for every kind of change.
- **A create, a fork and a restore always answer**, even after a cancel, so the agent learns what
  now exists. A fork's answer names the secrets that it didn't get.
- **An edit** gives the exact text to replace, and fails when the file changed since it was read.
  The rename is the last step, so a cut leaves the old file whole.
- Each failure is a tool result: the refusal's code, and then its message, unchanged.

## Commands and their output

- A command goes on after its tool has answered. Its output is kept for 10 minutes after it ends:
  the first and last 512 KiB, for 64 commands of a caller and 96 in all.
- A command belongs to the caller that started it and to the ID of its imp. To read or stop it, the
  caller must still have `exec` on that imp. The tools ask `imps.get` by the original ID and require
  `canExec` on that same ID. They check before each output read and before cancellation, then again
  after waiting for the command to end. They refuse when the ID or permission is missing.
- An ID that names no command of this caller answers `COMMAND_LOST`: "impd has no such command. It
  may have restarted; look in the imp before you run it again". Another caller's command answers the
  same.
- A stop sends SIGTERM to the process group, and SIGKILL after 2 s. Closing the connection alone
  wouldn't end a program that ignores SIGHUP.
- A guest's output stands between tags with an ending that the output doesn't contain, so a guest
  can't write a message that looks like the server's.

## Constraints

- A request from a page of another origin gets 403 before any credential is read. `/mcp` ignores the
  dashboard's cookie.
- Another caller's session gets a 404, as a missing one does.
- A caller has at most 16 sessions, and the host 256. The idle one used longest ago goes first, and
  a busy one never goes. When all are busy, the answer is 429.
- A second call with the ID of a running one is refused.
- A comment every 5 s keeps a silent call open.
- When `caller.ended` aborts, the caller's sessions and commands end.
- On the public port a tool call keeps its
  [place](../core/public-api.md#what-a-part-gives-the-server) until the tool ends, even when its
  client has left.
- The token of an open stream on the public port is checked every 10 minutes, through `findCaller`.
- No tool takes a path on the host.

## What can arrive in the middle

| Event                        | Outcome                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| impd is killed or restarts   | sessions, commands and output are lost; a stored change goes on                          |
| an old session ID after that | 404, and the client starts a new session                                                 |
| an old command after that    | `COMMAND_LOST`                                                                           |
| a lost answer to a create    | `imp_list` shows the imp, made or still being made                                       |
| the imp is removed or moves  | the command ends, and the tool says why                                                  |
| the imp's work is parked     | `PARKED` with the operation, and what the agent can still do                             |
| impd stops                   | each waiting tool answers with what it has, such as an operation's ID, then commands end |

## Behaviour kept and changed

| Behaviour                                        | Here                                         | Test                                        |
| ------------------------------------------------ | -------------------------------------------- | ------------------------------------------- |
| each tool is audited as the calls that it makes  | kept                                         | `create-mcp.test.ts`                        |
| removing a token ends its running command        | kept                                         | `create-mcp.test.ts`                        |
| clients with sessions and without both work      | kept                                         | `create-http-transport.test.ts`             |
| the two ports share no commands                  | changed: one transport, kept apart by caller | `it hides a command from another caller`    |
| only the public transport closes when impd stops | changed: it closes for both ports            | `it answers a waiting create when it stops` |
| only a create can be waited for                  | changed: every change                        | `it waits for a $change`                    |

## Builder decides

- the text of each tool's description and answers
- the split between the library and this folder

## Done when

Look beside each tick for the check. Unticked items remain open. Each test path starts in
`services/daemon/src/`, except those in `apps/` and `libs/`.

- [x] A page of another origin gets 403, and no caller is asked for:
      `it answers 403 to a page of another origin, and asks for no caller: %s on the %s listener` in
      `features/mcp/create-mcp.test.ts`
- [x] A command's later output can be read, and the command stopped, over HTTP and over stdio:
      `it runs a command, reads the rest of its output and stops it` in
      `features/mcp/create-mcp.test.ts`, and the same `over stdio` in
      `apps/cli/src/commands/mcp-command.test.ts`
- [x] A tool of each scope is refused to a token that doesn't allow it:
      `it refuses what the caller’s token doesn’t allow: %s` in `features/mcp/create-mcp.test.ts`
- [x] A call answers with an operation after 50 s of the test's clock, and `operation_wait` finishes
      it: `it finishes the wait for a create that took over 50 seconds` in
      `libs/mcp/src/tools/operation-wait-tool.test.ts`
- [x] `it answers COMMAND_LOST after a restart, and for another caller’s command` in
      `features/mcp/create-mcp.test.ts`
- [x] A cancel gets in when every place is taken on the public listener:
      `it lets a cancel through with every slot held, which stops its tool and frees a slot` in
      `api/public-listener.test.ts`
- [x] `it leaves the old file whole when a write is cut` in
      `libs/mcp/src/tools/write-script.test.ts`
- [x] The first five tests of the table above pass
- [x] `operation_wait` finishes the wait for each change that a tool makes: `it waits for a $change`
      (a restore, a fork, a sleep and a removal) and
      `it waits for a checkpoint and gives its reference` in
      `libs/mcp/src/tools/operation-wait-tool.test.ts`
- [x] If you import the core or another feature in the MCP feature, `bun run lint` fails under
      `daemon-mcp-dependencies` in [the lint rules](../../../.oxlintrc.json).
