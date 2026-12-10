# The CLI

`impz` is the command line for [impd](../architecture/overview.md), the daemon that runs the imps on
a host. Find the command in the table, then run it, or open its topic's guide. A program that reads
impz's output follows [JSON output](#json-output). impz saves the hosts it logs in to, each with its
token; pick one with `--host` or `impz host use`. To run impz from the repo, use `scripts/impz`.

| Command                                    | What it does                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `new [name]`                               | create and boot an imp (`--image`, `--cpus`, `--memory`, `--disk`)                                                   |
| `ls`, `info`                               | list imps; show RAM use and the budget                                                                               |
| `explain <name>`                           | show how the imp's last boot went, and what its checkpoints keep (`--json`)                                          |
| `exec <name> -- cmd`                       | run a command (`-t` for a terminal)                                                                                  |
| `console <name>`                           | open a shell in a session that outlives the terminal                                                                 |
| `sessions <name>`, `attach <name>`         | list sessions; attach to one from any machine                                                                        |
| `service add`, `ls`, `restart`, `rm`       | manage the processes an imp keeps running                                                                            |
| `logs <name> [service]`                    | print a service's log (`-f` to follow)                                                                               |
| `checkpoint`, `checkpoints`, `restore`     | save, list, pin and roll back disk states                                                                            |
| `fork <source> <name>`                     | copy an imp's disk, or a checkpoint (`--from`), or a running imp with its memory (`--memory`)                        |
| `move <name> <host>`                       | move an imp to another saved host (`--stop` for a cold move)                                                         |
| `disk resize <name> <size>`                | grow an imp's disk; the guest grows into it                                                                          |
| `gc [--dry-run]`                           | remove what a crash left; `--orphans` also deletes storage that no database row refers to                            |
| `db copy [name]`                           | copy impd's database while it runs, under its data directory                                                         |
| `backup run`, `ls`, `restore`, `check`     | back imps up off the host and restore them                                                                           |
| `sleep`, `wake`, `hold <name> <time>`      | sleep by hand; keep an imp awake for a while                                                                         |
| `start`, `stop`, `rm`                      | boot cold, shut down, destroy                                                                                        |
| `set <name>`, `top`                        | change CPU limit, weight, vCPUs, port, project, labels; watch resource use                                           |
| `url <name>`                               | print the imp's local and tailnet URLs, and its own tailnet name                                                     |
| `proxy <name> <port>...`                   | reach ports in the imp from this machine (`--reverse` the other way)                                                 |
| `cp <src> <dest>`                          | copy files and directories into or out of an imp                                                                     |
| `policy <name> [open\|public\|box\|none]`  | show or set what the imp may reach (`--allow` for box)                                                               |
| `net create`, `ls`, `rm`, `join`, `leave`  | private networks between imps (`impz new --net`)                                                                     |
| `expose <name>`, `unexpose <name>`         | serve the imp to the internet on your domain (`--auth token\|basic`)                                                 |
| `image build`, `builds`, `add`, `ls`, `rm` | manage images, and list the builds that run now                                                                      |
| `template create`, `ls`, `rm`              | make an image from an imp's disk, to create imps from                                                                |
| `secret add`, `ls`, `refresh`, `rm`        | keep API credentials in impd, never in a guest; renew OAuth tokens and test GitHub App mints                         |
| `identity jwks`, `identity key stage`      | show the keys that verify imp identity tokens, and change the key                                                    |
| `grant`, `revoke`, `grants`, `audit`       | let an imp use a token through the host-side broker                                                                  |
| `events [name]`                            | follow impd's events as JSON lines                                                                                   |
| `mcp --prefix <p>`                         | serve imps to a coding agent as MCP tools over stdio                                                                 |
| `oauth client`, `grant`, `passkey`         | manage the clients that may sign in, their grants, and passkeys                                                      |
| `bench`                                    | time create, wake and restore on this host ([benchmarks](./bench.md))                                                |
| `token new`, `ls`, `rm`, `key`, `whoami`   | scoped API tokens and their SSH keys, limited by grants if you like                                                  |
| `login <url>`, `host ls`, `use`, `rm`      | save impd hosts and their tokens; pick one (`--host`); `hosts` is short for `host ls`                                |
| `host key`, `trust`, `untrust`, `trusted`  | print this host's key; trust, untrust and list the hosts that this host trusts ([trust](./hosts.md#trusting-a-host)) |
| `completion bash\|zsh\|fish`               | print the shell completion script                                                                                    |

For the flags and rules missing from the table, read each topic's own guide beside this one:
[copying files](./cp.md), [services](./services.md), [session logs](./session-logs.md),
[networks](./networks.md), [images](./images.md), [templates](./templates.md),
[backups](./backups.md), [hosts and moves](./hosts.md), [events](./events.md) and [MCP](./mcp.md).

`impz new` and `impz fork` take `--project <name>` and a repeatable `--label key=value`. An imp in a
project is named `project/name` in every command, `impz ls` and `impz info` show it that way, and
its URL is its host label, `name--project`. A fork keeps its source's project and labels unless you
name others. `impz set` takes `--project <name>` to move an imp, `--no-project` to take it out of
its project, and `--label key=value` to give it a new set of labels: the labels you give replace
every label it has. When the imp is public and impd cannot write the DNS record of its new URL yet,
`impz set` warns and exits 0, and impd tries again every 10 minutes. A name in a project is 3 or
more characters with no `--`. Each of these refuses against an impd from before projects, which
would drop them, and changes nothing. `impz new --place` skips such a host.

`impz new` takes `--memory` and `--disk`, each in MiB or with a unit (`512m`, `2g`, `1t`). A disk is
32 GiB by default. `impz new` and `impz set` take `--cpu-limit` and `--cpu-weight`
([CPU limits](./cpu-limits.md)). `--max-memory`, up to four times `--memory`, lets the guest grow
under memory pressure and shrink when idle
([elastic memory](../architecture/lifecycle/elastic-memory.md)). `impz new --no-backup` keeps the
imp's disk and checkpoints out of every backup ([backups](./backups.md)).

For secrets and grants, including [GitHub App secrets](./connectors.md#github-app-secrets), read
[connectors](./connectors.md); for scopes and tailnet identity, read [tokens](./tokens.md). The
commands that print imps, images or checkpoints, and `impz info`, take `--json`.

The `artifacts` line of `impz info` lists the images, templates and checkpoints whose disk file is
missing or unreadable. Read the
[artifacts doc](../architecture/storage/artifacts.md#checking-the-files) for what it checks.

`impz fork --memory <source> <name>` copies a running imp with its memory. The fork wakes with its
processes running and a new identity, and the source's open exec streams end. It takes no
checkpoint, so `--memory` with `--from` fails before any request. impd refuses it when the source is
not running, when its agent is too old to take a new identity, and when the host has memory forks
off (see `IMP_MEMORY_FORKS` in the [configuration guide](./configuration.md)). Against an impd that
does not advertise memory forks, the command fails and makes no fork, because an impd from before
the feature would ignore `--memory` and copy the disk.

To find out why an imp's last boot was cold or restored, run `impz explain <name>`. It prints one
fact per line: the imp's name, its project, owner and labels when it has them, its state, and
whether the last boot restored the imp's memory or was cold, with the reason. A sleeping imp still
shows its last boot, and a `next boot` line when its next wake will be cold. A fork's first wake
reads `restored from a memory fork, with a new identity`, and an imp made from a boot template reads
`restored from a boot template`, followed by the reason when a wake fell back to the template.
`--json` prints the same facts as one object, with `restoredFrom` (`fork` or `template`) in
`lastBoot` for those two boots.

When a wake could not use the saved memory, `impz explain` also prints the fallback: the reason's
code (`none`, `incompatible`, `no-room`, `load-failed` or `wrong-guest`), its detail, when it
happened, and whether the saved memory is still on disk. impd reads the last boot from its event
log, which it prunes after 7 days, so an imp with no boot in the log shows
`not in impd's event log`. With `--json`, the fallback is as impd sends it.

`impz explain` adds a `move` line with the ticket and the other host when a move over a set holds
the imp, or when its last move over a set aborted ([hosts](./hosts.md#moves)).

An imp with checkpoints also lists them: each one's label, whether it is pinned, and its digest or
`sealing`. A `destroying` line says what a destroy deletes (the disk and each unpinned checkpoint)
and keeps (each pinned checkpoint). `impz checkpoint pin <name> <checkpoint>` pins one, and
`impz checkpoint unpin <name> <checkpoint>` lets it go. A pinned checkpoint of a destroyed imp stays
until the host operator releases it with `checkpoints.unpinKept`
([artifacts](../architecture/storage/artifacts.md)). Read
[`format-explain.ts`](../../packages/cli/src/output/format-explain.ts) for the exact lines and
[`fallback-schema.ts`](../../packages/api/src/schemas/fallback-schema.ts) for the fallback codes.

Every command except `impz exec`, `impz console` and `impz attach` exits 0 on success and 1 when
impd refuses the call. It exits 2 for a usage error: an unknown command or flag, a missing argument,
a bad size, a relative `image build --on-host` path, an `IMP_URL` that is not an http URL, or an
unknown `--host`. `impz ls --all` also exits 3 when only some hosts answered
([hosts](./hosts.md#one-view)). `impz exec`, `impz console` and `impz attach` exit with the
command's own code, or with 128 + n when signal n ended it. They also set these codes themselves:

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
in a script, it runs without a session unless you pass `--session`.

Ctrl-] detaches from a session (`--detach-key ctrl-<key>` or `none`; Escape, Backspace, Tab, Enter
and Return cannot be the key). Closing the terminal detaches as well. The shell keeps running in the
imp after a detach, and keeps running when the imp sleeps.

`impz sessions box` lists the sessions without waking the imp, and `impz sessions kill box main`
ends one. `impz attach box [main]` shows the session's recent output and goes on live, from any
machine. One terminal is attached at a time: a new attach takes the session over.

When impd restarts, the imp sleeps, or the connection drops under an attached terminal, the CLI
attaches again by itself for up to 60 s, waiting 1 s, then 2 s, then 4 s and at most 8 s between
tries. Meanwhile the detach key still detaches and Ctrl-C gives up (130, which is 128 + 2 for
SIGINT); other keys wait for the session. The CLI does not attach again once another terminal has
attached. A detach exits 0.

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
