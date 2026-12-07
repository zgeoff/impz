# The CLI

`impz` is the command line for [impd](../architecture/overview.md), the daemon that runs the imps on
a host. Find the command in the table, then run it, or open its topic's guide. A program that reads
impz's output follows [JSON output](#json-output). impz saves the hosts it logs in to, each with its
token; pick one with `--host` or `impz host use`. To run impz from the repo, use `scripts/impz`.

| Command                                    | What it does                                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new [name]`                               | create and boot an imp (`--image`, `--cpus`, `--memory`, `--disk`)                                                                                                          |
| `ls`, `info`                               | list imps; show RAM use and the budget                                                                                                                                      |
| `explain <name>`                           | show how the imp's last boot went, and what its checkpoints keep (`--json`)                                                                                                 |
| `exec <name> -- cmd`                       | run a command (`-t` for a terminal)                                                                                                                                         |
| `console <name>`                           | open a shell in a session that outlives the terminal                                                                                                                        |
| `sessions <name>`, `attach <name>`         | list sessions; attach to one from any machine                                                                                                                               |
| `service add`, `ls`, `restart`, `rm`       | manage the processes an imp keeps running                                                                                                                                   |
| `logs <name> [service]`                    | print a service's log (`-f` to follow)                                                                                                                                      |
| `checkpoint`, `checkpoints`, `restore`     | save, list, pin and roll back disk states                                                                                                                                   |
| `fork <source> <name>`                     | copy an imp's disk, or a checkpoint (`--from`)                                                                                                                              |
| `move <name> <host>`                       | move an imp to another saved host (`--stop` for a cold move)                                                                                                                |
| `disk resize <name> <size>`                | grow an imp's disk; the guest grows into it                                                                                                                                 |
| `gc [--dry-run]`                           | remove what a crash left; `--orphans` also deletes storage that no database row refers to                                                                                   |
| `db copy [name]`                           | copy impd's database while it runs, under its data directory                                                                                                                |
| `backup run`, `ls`, `restore`, `check`     | back imps up off the host and restore them                                                                                                                                  |
| `sleep`, `wake`, `hold <name> <time>`      | sleep by hand; keep an imp awake for a while                                                                                                                                |
| `start`, `stop`, `rm`                      | boot cold, shut down, destroy                                                                                                                                               |
| `set <name>`, `top`                        | change CPU limit, weight, vCPUs; watch resource use                                                                                                                         |
| `url <name>`                               | print the imp's local and tailnet URLs, and its own tailnet name                                                                                                            |
| `proxy <name> <port>...`                   | reach ports in the imp from this machine (`--reverse` the other way)                                                                                                        |
| `cp <src> <dest>`                          | copy files and directories into or out of an imp                                                                                                                            |
| `policy <name> [open\|public\|box\|none]`  | show or set what the imp may reach (`--allow` for box)                                                                                                                      |
| `net create`, `ls`, `rm`, `join`, `leave`  | private networks between imps (`impz new --net`)                                                                                                                            |
| `expose <name>`, `unexpose <name>`         | serve the imp to the internet on your domain (`--auth token\|basic`)                                                                                                        |
| `image build`, `builds`, `add`, `ls`, `rm` | manage images, and list the builds that run now                                                                                                                             |
| `template create`, `ls`, `rm`              | make an image from an imp's disk, to create imps from                                                                                                                       |
| `secret add`, `ls`, `refresh`, `rm`        | store API tokens and keys in impd, never in a guest; renew OAuth tokens, mint GitHub App tokens (`add --kind github-app`, [connectors](./connectors.md#github-app-secrets)) |
| `identity jwks`, `identity key stage`      | show the keys that verify imp identity tokens, and change the key                                                                                                           |
| `grant`, `revoke`, `grants`, `audit`       | let an imp use a token through the host-side broker                                                                                                                         |
| `events [name]`                            | follow impd's events as JSON lines                                                                                                                                          |
| `mcp --prefix <p>`                         | serve imps to a coding agent as MCP tools over stdio                                                                                                                        |
| `oauth client`, `grant`, `passkey`         | manage the clients that may sign in, their grants, and passkeys                                                                                                             |
| `bench`                                    | time create, wake and restore on this host ([benchmarks](./bench.md))                                                                                                       |
| `token new`, `ls`, `rm`, `key`, `whoami`   | scoped API tokens and their SSH keys, limited to some imps if you like                                                                                                      |
| `login <url>`, `host ls`, `use`, `rm`      | save impd hosts and their tokens; pick one (`--host`); `hosts` is short for `host ls`                                                                                       |
| `completion bash\|zsh\|fish`               | print the shell completion script                                                                                                                                           |

For the flags and rules missing from the table, read each topic's own guide beside this one:
[copying files](./cp.md), [services](./services.md), [session logs](./session-logs.md),
[networks](./networks.md), [images](./images.md), [templates](./templates.md),
[backups](./backups.md), [hosts and moves](./hosts.md), [events](./events.md) and [MCP](./mcp.md).

`--memory` and `--disk` take MiB or a unit (`512m`, `2g`, `1t`); a disk is 32 GiB by default.
`impz new` and `impz set` take `--cpu-limit` and `--cpu-weight` ([CPU limits](./cpu-limits.md)).
`--max-memory` (up to 4 × `--memory`) lets the guest grow under memory pressure and shrink when idle
([elastic memory](../architecture/lifecycle/elastic-memory.md)). `impz new --no-backup` keeps the
imp's disk and checkpoints out of every backup ([backups](./backups.md)).

For secrets and grants, read [connectors](./connectors.md); for scopes and tailnet identity, read
[tokens](./tokens.md). Commands that print imps, images, checkpoints or `info` take `--json`.

The `artifacts` line of `impz info` lists the images, templates and checkpoints whose disk file is
missing or unreadable. Read the
[artifacts doc](../architecture/storage/artifacts.md#checking-the-files) for what it checks.

To find out why an imp's last boot was cold or restored, run `impz explain <name>`. It shows how the
boot went, one fact per line: the imp's name and state, and whether the last boot restored the imp's
memory or was cold, with the reason. A sleeping imp still shows its last boot, and a `next boot`
line when its next wake will be cold. When a wake could not use the saved memory, it also shows the
fallback: the reason's code (`none`, `incompatible`, `no-room`, `load-failed` or `wrong-guest`), its
detail, when it happened, and whether the saved memory is still on disk. impd reads the last boot
from its event log, which it prunes after 7 days, so an imp with no boot in the log shows
`not in impd's event log`. `--json` prints the same facts as one object, with the fallback as impd
sends it.

An imp with checkpoints also shows them: each one's label, whether it is pinned, and its digest or
`sealing`, then a `destroying` line that says what a destroy deletes (the disk and each unpinned
checkpoint) and keeps (each pinned checkpoint). `impz checkpoint pin <name> <checkpoint>` pins one,
and `impz checkpoint unpin <name> <checkpoint>` lets it go. A pinned checkpoint of a destroyed imp
stays until the host operator releases it. Read
[`format-explain.ts`](../../packages/cli/src/output/format-explain.ts) for the exact lines and
[`fallback-schema.ts`](../../packages/api/src/schemas/fallback-schema.ts) for the fallback codes.

Every command except `impz exec`, `impz console` and `impz attach` exits 0 on success, 1 when impd
refuses the call, and 2 for a usage error (an unknown command or flag, a missing argument, a bad
size, a relative `image build --on-host` path, an `IMP_URL` that is not an http URL, an unknown
`--host`). `impz exec`, `impz console` and `impz attach` exit with the command's own code, or with
128 + n when signal n ended it. They also set these codes themselves:

| Code | When                                                                                  |
| ---- | ------------------------------------------------------------------------------------- |
| 1    | impd cannot ensure what `--require` asks for, so nothing ran (`PRECONDITION_FAILED`)  |
| 2    | a usage error, such as no command after `--`                                          |
| 127  | the command could not start (`EXEC_FAILED`)                                           |
| 141  | the CLI's own output closed, as in `impz exec box -- cat big \| head`                 |
| 254  | another terminal attached to the session and took it over                             |
| 255  | impz failed: impd unreachable, a rejected token, an unknown imp, a dropped connection |

`impz console box` starts the session `main`, or attaches to it if it runs (`--session <name>` picks
another, `--no-session` gives a shell that ends with the terminal). Without a terminal on stdin, as
in a script, it runs without a session unless you pass `--session`. Ctrl-] detaches
(`--detach-key ctrl-<key>` or `none`; Escape, Backspace, Tab, Enter and Return cannot be the key).
Closing the terminal detaches as well, and the shell keeps running in the imp, through a sleep too.

`impz sessions box` lists the sessions without waking the imp, `impz attach box [main]` shows the
session's recent output and goes on live from any machine, and `impz sessions kill box main` ends
one. One terminal is attached at a time: a new attach takes the session over. When impd restarts,
the imp sleeps, or the connection drops under an attached terminal, the CLI attaches again by itself
for up to 60 s, waiting 1 s, then 2 s, then 4 s and at most 8 s between tries. Meanwhile the detach
key still detaches and Ctrl-C gives up (130, which is 128 + 2 for SIGINT); other keys wait for the
session. The CLI does not attach again once another terminal has attached. A detach exits 0.

A signal to the CLI (Ctrl-C without `-t`, SIGTERM, SIGHUP) goes to the command, except in a session,
where the CLI detaches. A second signal ends the session with 128 + n, so the CLI stops even when
the command ignores the signal or impd stopped answering. A signal before the command starts ends
the session at once, also with 128 + n. With `-t`, Ctrl-C is a key the command reads.

## JSON output

When a program reads impz, have it read the `--json` output of the commands in
`packages/cli/json-output-schema.json`, such as `impz info --json` and `impz db copy --json`. That
file holds one JSON Schema per command, and the schema is the contract: within one major version,
each field in it keeps its name and type, and a required field stays present. The breaking-change
check fails a pull request that removes or renames such a field, or drops a command from the file,
unless the change is marked to ship as a new major
([breaking changes](../runbooks/releasing.md#breaking-changes)). A command prints the answer of the
impd it talks to, so a newer impd can add fields that the schema does not hold. Have your program
skip each field it does not know. The `--json` output of any other command or mode, such as
`impz ls --all --json`, can change in any release.
