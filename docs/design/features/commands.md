# Running something in a guest

How does a client run a program, open a console or copy a file, and what ends it?

[Programs](../services/programs.md) starts the program and keeps the imp awake. This feature is what
clients talk to: a WebSocket that carries the program's input and output, tickets with which a
browser opens one, and calls that write or remove single files. It is a sketch that tests the core.

```ts
export interface CommandNeeds {
  readonly openProgram: Programs['openProgram'];
  readonly access: Pick<Access, 'findCaller' | 'checkImp' | 'checkHost' | 'recordCall'>;
  readonly appendEvent: Core['events']['append'];
  readonly transact: Core['transact'];
  readonly now: () => number;
}
```

`needsBroker` in the start message becomes `needsSetUp` in the call. The refusal that comes back is
`BROKER_NOT_READY`, with the reason.

## What it keeps

It has no table. In memory: open sockets, and the tickets with which a browser opens one. A ticket
is good for 30 seconds and one use, for one imp by its ID. A caller has at most 32, and impd 1,024.
At its cap a caller loses its own oldest one.

It has no hook, no loop and no stored work. The closing that its `open` returns ends every socket
with code 1012, "restarting", which happens [before any imp sleeps](../core/start-and-stop.md#stop).

## Procedures

| Way in                          | Needs                | Notes                                                                                               |
| ------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `/exec`, a WebSocket            | `exec` on the imp    | a [route](../core/public-api.md#what-a-part-gives-the-server); the start message names what to open |
| the same, for a copy            | `manage` on the imp  | it runs as root, so a ticket never opens one                                                        |
| the same, outside the container | `manage` on the host | never with a ticket, a session or `needsBroker`                                                     |
| `exec.ticket`                   | `exec` on the imp    | when it is used, the caller's rights are read again                                                 |
| `files.write`, `files.remove`   | `exec` on the imp    | one file under `/run/imp/files`                                                                     |

## Constraints

- A program without a session gets a hangup when its connection goes. A session goes on.
- Output waits while the client has more than 1 MiB unread. A copy has windows of 1 MiB both ways,
  and a client that sends a frame past the window is cut off.
- When the caller's credential goes, its sockets close with code 1008.
- Each open writes one audit row. One outside the container also appends an `AgentExec` event.
- An answer that a session is gone carries the imp's `coldBoots`, so the caller sees why.

## What can arrive in the middle

| Event                       | While it opens                                                                          | While it runs                                                               |
| --------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| impd is killed              | nothing was promised; a set-up runs again and leaves unchanged files alone              | the program gets a hangup; a session goes on, and the client attaches again |
| killed before the row is in | the session runs, and an attach with `needsBroker` is refused: end it and start another |                                                                             |
| the guest dies              | the open fails                                                                          | an error for a program, `lost` for a session                                |
| a stop somebody asked for   | the plain open fails; the one with the broker holds the turn, and the stop waits        | the stream ends with the VM                                                 |
| the client leaves           | its place in the queue goes; a wake that began goes on                                  | as when the connection goes                                                 |
| the same request twice      | two programs                                                                            | two programs                                                                |
| the imp is claimed          | the claim's own refusal, such as `MOVING`                                               | the stop after the claim ends it                                            |

A caller that gets `BROKER_NOT_READY` reads the grants and tries again: a failed set-up is
forgotten, so the next command repeats it.

## Today's behaviour

| Behaviour                                                | Here | Test                                                        |
| -------------------------------------------------------- | ---- | ----------------------------------------------------------- |
| a ticket works once, and a wrong guess doesn't use it up | kept | "#redeem leaves the real ticket usable after a wrong guess" |

## Builder decides

- how sockets and tickets are kept

## Designer's calls

- A plain command starts without credentials when the set-up fails, and the log says so. Refusing it
  would stop commands that need none.
- Accepted risk: a caller whose rights shrink keeps the stream it has. An operator ends it by
  removing the credential.

## Done when

- [ ] "it cuts off a client that sends past the window of a copy"
- [ ] "it closes the sockets of a credential that goes, with 1008"
- [ ] "it opens nothing with a ticket that was used, and nothing as root with any ticket"
- [ ] "it ends every socket with restarting before an imp sleeps"
- [ ] "it answers a claimed imp with its owner's refusal"
