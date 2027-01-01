# Running commands and copying files

Commands owns the `/exec` socket, the RPC that issues its tickets, and the RPCs that write and
remove guest files. Access identifies the caller and checks grants. Programs opens the stream and
holds a use on the imp. The guest agent carries out file writes and removals.

## Opening an exec socket

Connect to `/exec` on the API listener with a bearer token, a tailnet identity accepted by Access,
or a ticket in the `ticket` query field. The browser obtains a ticket through `exec.ticket`, which
needs `exec` on the named imp. The ticket identifies the imp by ID, expires after 30 seconds, and
works once. A wrong secret leaves the ticket usable. An open with a ticket runs as the caller that
asked for the ticket. Impd checks that caller's rights again at the open, so a caller that lost them
gets a refusal on the socket. Impd keeps tickets in memory and evicts the oldest when the caller
reaches 32 live tickets or the host reaches 1,024.

| First message                | Permission          | Ticket works | Audit name                           |
| ---------------------------- | ------------------- | ------------ | ------------------------------------ |
| `start` for a command        | `exec` on the imp   | Yes          | `exec`, or `console` with a terminal |
| `start` with a named session | `exec` on the imp   | Yes          | `console`                            |
| `attach`                     | `exec` on the imp   | Yes          | `attach`                             |
| `start` with the tar tool    | `manage` on the imp | No           | `cp`                                 |
| `start` with `outer`         | Host-wide `manage`  | No           | `exec-agent`                         |

The tar tool runs as root. An outer exec runs as root alongside the agent, outside the image's
container. An attach with `wake: false` waits without waking the imp. A command that asks for the
broker gets `BROKER_NOT_READY` if setup fails. A plain command can run without broker credentials
when setup fails.

Commands resolves the target before the open and uses its ID for both the program and the audit row.
An absent imp, an imp hidden by a claim, and an imp outside the caller's grants return the same
`NOT_FOUND` reply. Impd checks the current claim at guest admission. A failed open sends the
refusal's code, message, and data. If a visible imp is claimed, or a move hides an imp on which the
caller has `exec`, the open and both file RPCs return the claim owner's refusal. A caller with
`exec` can still issue a ticket for a claimed imp that is visible. Each attempt that reaches target
resolution records its outcome without the command line or environment. When the agent accepts an
outer exec, impd appends an `AgentExec` event with the executable name.

## Stream lifetime

The [exec wire contract](../../../../../libs/api/src/protocols/exec-client-message-schema.ts)
defines the control messages and binary channels. A client waits for `started` before sending input.
A tar stream acknowledges input and output against 1 MiB windows. Impd accepts up to one 64 KiB
frame past the input window. Socket output pauses while more than 1 MiB waits to send.

Closing the socket releases the guest use. The agent hangs up a plain command and keeps a named
session running. A later attach can resume by execution generation and offset. If the session is
gone, the refusal can include the cold boots that explain the loss.

| Close code | When impd sends it                                                     |
| ---------- | ---------------------------------------------------------------------- |
| `1000`     | The command exited or the session detached.                            |
| `1008`     | The caller's credential ended, including token removal or narrowing.   |
| `1011`     | The message, stream, or program open failed.                           |
| `1012`     | Impd is restarting and closes the socket before putting imps to sleep. |

## Writing and removing guest files

To write or remove a file, the caller needs `exec` on the imp. For a running imp with a free turn,
impd rechecks the caller and binds the guest use without taking the turn. If impd takes the turn, it
rechecks the caller after the wait, and again once a wake or a boot is done. So a caller that loses
its right in between changes nothing in the guest. The use ends when the agent replies, so the imp
can sleep again.

`files.write` writes up to 512 KiB of UTF-8 text under `/run/imp/files` and returns the full guest
path. `files.remove` reports whether it removed a file. Both take relative paths that exclude the
agent's staging files. The SDK waits for the RPC reply without a fixed deadline. The
[guest agent protocol](../../../../../docs/reference/agent-protocol.md) defines the requests sent to
the agent.
