# impz as tools for an agent

How does an agent use impz as a set of tools, and what limits it?

An agent connects to `/mcp` and gets tools to make an imp, run commands in it, edit its files and
save checkpoints. Each tool is one or more calls of the [public API](../core/public-api.md), made as
the caller. So a tool can do nothing that the caller couldn't do without it, and no access rule is
written twice. This page is a sketch.

## The call

```text
imp_create { image: "ubuntu", name: "tidepool" }
  imp tidepool is running
imp_exec { name: "tidepool", command: "make test", waitSeconds: 10 }
  still running after 10 s, command cmd_81; read it with imp_output
  <output-x7f2>…</output-x7f2>
```

There are three ways in, with the same tools:

| Way in            | Who calls                                          | Which tools are listed                 |
| ----------------- | -------------------------------------------------- | -------------------------------------- |
| `/mcp` on the API | whoever has a token, or an address on the tailnet  | those of the highest scope they have   |
| the public port   | clients that signed in with OAuth, service clients | the same                               |
| `impz mcp`, stdio | a local agent; it runs in the CLI, outside impd    | all; the token still decides each call |

## What it asks for

```ts
// features/mcp
export interface McpNeeds {
  // The whole API as this caller has it, without leaving the process. Each call is checked and
  // audited like one from outside. The feature list builds it from the declared procedures.
  readonly openClient: (caller: Caller) => ImpdClient;
  readonly findCaller: Access['findCaller'];
}
```

```ts
export function createMcp(needs: McpNeeds) {
  // sessions, commands and their output, shared by both listeners
  const transport: McpTransport = createHttpTransport({ openClient: needs.openClient });

  // which kinds of caller count here is decided by the listener that the request came in on
  const handle = async (request: Request, from: RequestFacts) => {
    const caller = await needs.findCaller(from);

    return isRefused(caller) ? respondRefused(caller) : transport.respond(request, caller);
  };

  return {
    name: 'mcp',
    routes: [{ path: '/mcp', on: ['api', 'public'], answersWithin: { hours: 24 }, handle }],
    open: async () => () => transport.close(), // ends each call, then each command
  } satisfies Feature & ApiPart;
}
```

It asks nothing of the core, and has no table, hook, part, loop or stored work. The tools live in a
library, so the CLI serves the same ones.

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
- **A create, a fork and a restore always answer**, also after a cancel, so the agent learns what
  now exists. A fork's answer names the secrets that it didn't get.
- **An edit** gives the exact text to replace, and fails when the file changed since it was read.
  The rename is the last step, so a cut leaves the old file whole.

## Commands and their output

- A command goes on after its tool has answered. Its output is kept for 10 minutes after it ends:
  the first and last 512 KiB, for 64 commands of a caller and 96 in all.
- A command belongs to the caller that started it and to the ID of its imp. To read or stop it, the
  caller must still have `exec` on that imp: the tool asks `imps.get` and reads `allowedActions`.
- A stop sends SIGTERM to the process group, and SIGKILL after 2 s. Closing the connection alone
  wouldn't end a program that ignores SIGHUP.
- What a guest prints stands between tags with an ending that the text doesn't contain, so a guest
  can't write a message that looks like the server's.

## Constraints

- A request from a page of another origin gets 403 before any credential is read. `/mcp` ignores the
  dashboard's cookie.
- Another caller's session answers as a missing one, with 404.
- A caller has at most 16 sessions, and the host 256. The idle one used longest ago goes first, and
  a busy one never goes. When all are busy, the answer is 429.
- A second call with the ID of a running one is refused.
- A comment every 5 s keeps a silent call open, and `/mcp` declares its limit in hours.
- When a credential ends, so do its sessions and its commands.
- On the public port a tool call keeps its
  [place](../core/public-api.md#what-a-part-gives-the-server) until the tool ends, though its client
  left. A cancel is a small request, so it gets in when the rest is full.
- An open stream on the public port has its token checked every 10 minutes.
- No tool takes a path on the host.

## What can arrive in the middle

| Event                        | Outcome                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| impd is killed or restarts   | sessions, commands and output are lost; a stored change goes on                          |
| an old session ID after that | 404, and the client starts a new session                                                 |
| an old command after that    | `COMMAND_LOST`: "impd restarted; look in the imp before you run it again"                |
| a lost answer to a create    | `operations.list` finds it; `imp_list` shows the imp                                     |
| the imp is removed or moves  | the command ends, and the tool says why                                                  |
| the imp's work is parked     | `PARKED` with the operation, and what the agent can still do                             |
| impd stops                   | each waiting tool answers with what it has, such as an operation's ID, then commands end |

Each failure is a tool result that starts with the refusal's code, so an agent can act on it without
reading a log.

## Where it strains

- It needs all procedures of all features, and yet it knows none: `openClient` hides them. The
  feature list must therefore join the procedures before it makes this feature, and mount its route
  after.
- impd uses its own published client inside itself. In return, a tool behaves the same over stdio
  and over HTTP, and the tests of one cover both.

## Behaviour kept and changed

| Behaviour                                        | Here                                         | Test                                                           |
| ------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------- |
| each tool is audited as the calls that it makes  | kept                                         | `create-mcp-endpoint.test.ts`                                  |
| removing a token ends its running command        | kept                                         | `create-mcp-endpoint.test.ts`                                  |
| clients with sessions and without both work      | kept                                         | `create-http-transport.test.ts`                                |
| the two ports share no commands                  | changed: one transport, kept apart by caller | the builder writes "it hides a command from another caller"    |
| only the public transport closes when impd stops | changed: it closes for both ports            | the builder writes "it answers a waiting create when it stops" |
| only a create can be waited for                  | changed: every change                        | the builder writes "it waits for a restore"                    |

## Builder decides

- the text of each tool's description and answers
- the split between the library and this folder

## Done when

- [ ] "it runs a command, reads the rest of its output and stops it", over HTTP and over stdio
- [ ] "it refuses what the caller's token doesn't allow", for one tool of each scope
- [ ] "it answers with an operation after 50 s, and operation_wait finishes it", on the test's clock
- [ ] "it says that a command was lost after a restart"
- [ ] "it lets a cancel in when every place is taken"
- [ ] "it leaves the old file whole when a write is cut"
- [ ] import lint refuses a planted import of the core or of a feature from this folder
