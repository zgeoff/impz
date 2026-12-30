# Running something in a guest

How does a client run a program, open a console or copy a file, and what ends it?

[Programs](../services/programs.md) starts the program and keeps the imp awake. This feature is what
clients talk to: a WebSocket that carries the program's input and output, tickets with which a
browser opens one, and calls that write or remove a single file.

```ts
export interface CommandDeps {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp'>;
  readonly access: Pick<Access, 'findCaller' | 'checkImp' | 'checkHost' | 'recordCall'>;
  readonly openProgram: Programs['openProgram'];
  readonly transact: Core['transact'];
  readonly appendEvent: Core['events']['append'];
  readonly nowMs: () => number;
  readonly log: Log;

  // the guest agent's protocol, from the drivers; 10 s each, then it throws
  readonly writeFile: (
    dial: Guest['dial'],
    path: string,
    content: string,
  ) => Promise<Refused | null>;
  readonly removeFile: (dial: Guest['dial'], path: string) => Promise<boolean | Refused>;
}
```

It declares `procedures`, one route and `open`. It has no table, hook, loop or stored work.

## What a client can open

`/exec` is a [`SocketRoute`](../core/public-api.md#what-a-part-gives-the-server) on the `api`
listener, with hours to answer. The messages on it stay as they are in the API contract. The first
one is `start` or `attach`:

| First message              | `ProgramStart.kind` | Needs                | A ticket opens it | Name in the audit log                |
| -------------------------- | ------------------- | -------------------- | ----------------- | ------------------------------------ |
| `start`                    | `program`           | `exec` on the imp    | yes               | `exec`, or `console` with a terminal |
| `start` with a `session`   | `session`           | `exec` on the imp    | yes               | `console`                            |
| `attach`                   | `attach`            | `exec` on the imp    | yes               | `attach`                             |
| `start` with `tool: 'tar'` | `copy`              | `manage` on the imp  | no: it is root    | `cp`                                 |
| `start` with `outer`       | `agent`             | `manage` on the host | no: it is root    | `exec-agent`                         |

`outer` runs the program as root beside the guest agent, outside the container that holds the image.

- `require: ['broker']` becomes `needsSetUp: true`. The refusal is `BROKER_NOT_READY`, with the
  reason.
- `log: true` on a `start` with a session becomes `isLogged`. An `attach` that goes on after a break
  names the run and the offset, which become `resumeFrom`.
- `wake: false` on an `attach` becomes `wakes: false`. Everything else wakes the imp.
- The name of the imp is turned into an ID once, before the audit row and the open. A name that no
  imp has answers `NOT_FOUND` to every caller, in the same words as for an imp that the caller can't
  see. So the answer never tells a stranger which imps exist.

```ts
interface OpenHow {
  readonly wakes: boolean;
  readonly needsSetUp: boolean;
  readonly clientLeft: Stop;
}

const openFor = async (caller: Caller, id: ImpID, start: ProgramStart, how: OpenHow) => {
  const isHostWide = start.kind === 'agent';
  const onHost = deps.access.checkHost(caller, 'manage');
  const scope = start.kind === 'copy' ? 'manage' : 'exec';
  const by: Check = isHostWide ? (trx) => onHost(trx) : deps.access.checkImp(caller, { scope });

  const stream = await deps.openProgram(id, by, {
    start,
    wakes: how.wakes,
    needsSetUp: how.needsSetUp,
    signal: AbortSignal.any([caller.ended, how.clientLeft]),
  });

  deps.access.recordCall({
    procedure: pickAuditName(start),
    caller: caller.principal.id,
    impID: id,
    input: null, // a command line or a variable can hold a secret
    refusedWith: isRefused(stream) ? stream.code : null,
  });

  if (isHostWide && !isRefused(stream)) {
    await recordAgentExec(caller, id, start); // an AgentExec event; a failed write is only logged
  }

  return stream;
};
```

A failed open answers with an `error` message that has the refusal's code, message and data. When a
session is gone, the data has the imp's `coldBoots`, so the caller sees why.

## Tickets

A browser can't send a bearer token with a WebSocket, so it asks `exec.ticket` for a ticket and puts
that in the address.

- A ticket is good for 30 seconds and one use, for one imp by its ID. Only its hash is kept, in
  memory. A wrong guess doesn't use it up.
- It keeps the `Caller` that asked for it. The check of the open reads that caller's rights again,
  and a caller whose credential has gone has no ticket any more.
- A caller has at most 32 live tickets, and impd 1,024. At either limit the oldest goes: the
  caller's own first, then the oldest of all.

## Procedures

| Procedure      | Needs             | Answers                                                               |
| -------------- | ----------------- | --------------------------------------------------------------------- |
| `exec.ticket`  | `exec` on the imp | the ticket, its end and the imp's ID; the audit log has refusals only |
| `files.write`  | `exec` on the imp | the full path                                                         |
| `files.remove` | `exec` on the imp | whether there was such a file                                         |

A file is at most 512 KiB, and lies under `/run/imp/files`. Both calls open the guest with
`countAs: 'exec'` and `mode: 'wake'`, and end the use when the agent has answered.

The [MCP server](./mcp.md) runs programs through the API client that serves every part's routes, so
it calls nothing here.

## Constraints

- A program without a session gets a hangup when its connection goes. A session goes on.
- Output waits while the client has more than 1 MiB unread. A copy has windows of 1 MiB both ways,
  and a client that sends a frame past the window is cut off.
- When the caller's credential goes, its sockets close with code 1008.
- `open` returns a closing that ends every socket with code 1012, "restarting". It runs
  [before any imp sleeps](../core/start-and-stop.md#stop).
- Each open writes one audit row, a refused one too.

## What can arrive in the middle

[Programs](../services/programs.md#what-can-arrive-in-the-middle) says what happens to the program.
For the client:

| Event                  | While it opens                                             | While it runs                                            |
| ---------------------- | ---------------------------------------------------------- | -------------------------------------------------------- |
| impd is killed         | the connection drops, and nothing was promised             | the connection drops; the client attaches to a session   |
| the guest dies         | an `error` message                                         | an `error` for a program, `detached: lost` for a session |
| the client leaves      | its place in the queue goes; a wake that began goes on     | a program gets a hangup                                  |
| the same request twice | two programs                                               | two programs                                             |
| the imp is claimed     | an `error` with the claim's own refusal, such as `MOVING`  | the stop after the claim ends it, as for a dead guest    |
| a file call is cut off | the file is there whole or not at all; send the call again |                                                          |

A caller that gets `BROKER_NOT_READY` reads the grants and tries again: a failed set-up is
forgotten, so the next command repeats it.

## Today's behaviour

| Behaviour                                                | Here | Test                                                        |
| -------------------------------------------------------- | ---- | ----------------------------------------------------------- |
| a ticket works once, and a wrong guess doesn't use it up | kept | "#redeem leaves the real ticket usable after a wrong guess" |
| the messages, close codes and windows of `/exec`         | kept | `exec-client-message-schema.test.ts`                        |

## Builder decides

- how sockets and tickets are kept, and how the windows are counted

## Designer's calls

- A plain command starts without credentials when the set-up fails, and the log says so. Turned
  down: refusing it, which would stop commands that need none.
- Accepted risk: a caller whose rights shrink keeps the stream it has. An operator ends it by
  removing the credential.

## Done when

A line gets its tick when a test proves it, and names that test. The tests are in
[create-commands.test.ts](../../../services/daemon/src/features/commands/create-commands.test.ts),
[create-exec-session.test.ts](../../../services/daemon/src/features/commands/create-exec-session.test.ts),
[exec-grant.test.ts](../../../services/daemon/src/features/commands/exec-grant.test.ts),
[create-file-api.test.ts](../../../services/daemon/src/features/commands/create-file-api.test.ts)
and
[build-audited-backend.test.ts](../../../services/daemon/src/features/commands/build-audited-backend.test.ts).

- [x] A missing imp and one out of sight get the same answer:
      `it gives a hidden imp and the same absent imp identical exec refusals`
- [x] A client that sends past the window of a copy is cut off:
      `it cuts off a tool client that sends stdin past the window`
- [x] The sockets of a credential that goes are closed with 1008:
      `it closes a live exec with 1008 and ends its guest use when its token is removed`
- [x] A used ticket opens nothing, and no ticket opens anything as root:
      `it refuses an exec ticket used once`, `it refuses a tool on a ticket's own imp` and
      `it refuses an exec in the agent on a ticket's own imp`
- [x] When impd stops, every socket ends with 1012 before an imp sleeps:
      `it closes a live exec with 1012 and releases its guest use before shutdown sleep` and
      `it closes an idle exec socket with 1012 when the API disconnects sockets`
- [x] A claimed imp gets its owner's refusal:
      `it applies visibility to Commands requests on a $visibility claimed imp` and
      `it refuses queued Commands requests when a $visibility claim lands`
- [x] Each open writes one audit row, a refused one too, and none has the command line:
      `it audits an exec on a ticket the token asked for as the token` reads the stored row, and
      `it audits a plain exec as an exec, with no failure once it opens` and
      `it audits a terminal exec as a console, with what it failed with` check all that a row gets
- [x] A program outside the container appends an `AgentExec` event, and no other program does:
      `it publishes an exec in the agent once the agent took it, naming only the command` and
      `it publishes nothing for a plain exec`
- [x] A file is written and removed in a sleeping imp, which can then sleep again:
      `it wakes a sleeping imp to write a file and lets it sleep again` and
      `it wakes a sleeping imp to remove a file and releases the exec use`
