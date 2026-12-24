# exec-and-files

A user runs commands in an imp as root, copies files in and out, and keeps processes running as
services. An MCP client reads and writes the imp's files. On a real VM.

## Sub-features

- exec: `impz exec <imp> -- <command>` runs the command in the guest and prints its output. The
  guest's hostname is the imp's name. An exec wakes a sleeping imp.
- copy: `impz cp <file> <imp>:<dir>` copies a file in, and the reverse copies one out.
- services: `impz services add <imp> <service> -- <argv>` starts a process that impd keeps running.
  `impz services list <imp>` shows its state and PID, and `impz services logs <imp> <service>`
  prints its output. The `tiny` image runs the service `www` already.
- console and sessions: `impz console <imp>` opens a shell in a session that outlives the terminal,
  and `ctrl+]` detaches from it. `impz sessions list <imp>` lists the sessions.
- The MCP client can reach only imps named `wv-mcp-*`. Use one to try `imp_write`, `imp_read` and
  `imp_exec`.
- remove: `impz remove` destroys the imp, and prints `{}`.

## How a user reaches it

- The CLI, in the `shell` terminal program on `local-kvm`.
- An MCP client, through `bun verify mcp call`.

## How to drive it

```wringer
bun verify terminal start shell
bun verify terminal type --text 'impz create wv-exec --image tiny --human'
bun verify terminal press enter
bun verify terminal wait --regex 'wv-exec +running' --timeout-ms 60000
bun verify terminal type --text 'impz exec wv-exec -- uname -a'
bun verify terminal press enter
bun verify terminal wait --regex '^Linux '
```

- See the imp's name as the hostname in the `uname` line.
- Copy a file you wrote in `shell` into the imp, and `cat` it back with `impz exec`.
- Add a service that prints a line every few seconds, and read `impz services logs`.
- Over MCP, create `wv-mcp-files` with `imp_create`. Write a file with `imp_write` and read it with
  `imp_read`. Change a unique match with `imp_edit`, then check the new line with `imp_read`.
- Start a command with `imp_exec` and `waitSeconds` set to zero. Pass the returned reference to
  `imp_output` to read the output and to `imp_stop` to stop the command.
- Type `impz console wv-exec`, run a command in it, press `ctrl+]` with `terminal press`, and see
  the session in `impz sessions list wv-exec`.
- End with `impz remove` on each imp.

## Gotchas

- The first `impz create` on a run can take most of a minute, so give its wait a long timeout.
