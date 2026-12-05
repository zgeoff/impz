# Development

How to check a change before you push it, and what CI and the branch rules do with it. Set up the
dev instance with the [install guide](../guides/install.md).

## Checks

```sh
bun run typecheck && bun run lint && bun run test
bun run test:dashboard            # the dashboard's component tests, in their own run
bun run test:host                 # nft and iptables in namespaces; IMP_HOST_TESTS=required fails a skip
bun run test:pebble               # the ACME issuer against Pebble in Docker
bun run test:headscale            # tailscale-up.sh joining Headscale in Docker with a tagged key
bun run test:docker               # the CLI's build context against docker buildx
IMP_TEST_SMALL_FS=<dir> bun run test:small-fs   # disk holds and data blocks on a small loop-mounted XFS
bun run format:check && bun run deadcode
actionlint && zizmor --config .github/zizmor.yml .github   # the workflows, as CI lints them
hadolint host/Dockerfile images/base/Dockerfile images/examples/*/Dockerfile
bun run lint:docs                 # every docs link, and every docs/ path code cites, resolves
bun run lint:formula              # ruby parses the Homebrew formula that build-formula.sh prints
bun run lint:images               # each example image starts from the pinned base and checks its downloads
bun x chex workflows              # the workflow lint that CI's checks job runs
(cd agent && gofmt -l . && go vet ./...)   # gofmt -l lists unformatted files
(cd host/ksm-exec && gofmt -l . && go vet ./... && go test ./...)   # ksm-exec, a Go module of its own
(cd host/oci-fetch && gofmt -l . && go vet ./... && go test ./...)  # oci-fetch, a Go module of its own
(cd host/uffd-handler && gofmt -l . && go vet ./... && go test ./...)  # uffd-handler, a Go module of its own
(cd agent && go tool -modfile=tools/go.mod golangci-lint run --build-tags root ./...)   # the lint CI runs
scripts/test-go.sh                # the agent's Go tests with -race; prints the slowest cases
scripts/test-e2e.sh --clean       # end to end, from a clean state
```

`bun run check` runs the whole-tree gates that CI's `checks` and `unit` jobs run: dead code, format,
the type-aware lint (`bun run lint:full`), the docs checks, types and every test. Both need more
memory than a small host has, so never run `bun run check` or `bun run lint:full` locally: leave
both to CI. CI runs `bun run test` in one job with two workers, in a cgroup capped at 1792 MiB with
no swap, through `diet`, so the run fails there before it outgrows a 2 GiB imp. The shared checks
job lints the shell with the shellcheck and shfmt that it installs. The `lint` job in
`.github/workflows/pr.yml` pins zizmor and hadolint; install them at the versions it pins to run
them locally. When a change touches the lifecycle, the agent or the host, run the end-to-end harness
against a real instance.

`bun run deadcode` runs knip twice: over the whole tree, then in production mode, which leaves out
every test file. The production run fails on an export that only a test imports. Un-export it when
no test needs it, or tag it `/* @internal */` when a test calls it directly. The tag takes one star,
because the shared lint config bans JSDoc blocks and knip reads a tag from any block comment.

## End-to-end tests

`scripts/test-e2e.sh` brings up the dev instance (`scripts/dev/dev.sh`), then runs each journey file
of each suite as its own `bun test` process, and resets the suite's leftovers after each one. A
journey file is one `<kind>-<journey>.test.ts` file in `packages/daemon/e2e/`, such as
`journey-sleep-memory.test.ts`. Each case drives impd the way a user would: through the `impz` CLI,
through `ssh`, `scp` or `sftp` in the SSH suites, or through a browser in the dashboard suite. The
suites run in this order:

| Suite             | What it proves                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lifecycle`       | new, exec (stdin, stderr, exit codes, `-t`), console, egress, stop and start                                                                                                                                                                  |
| `docker`          | Docker in an `images/base` imp: run, build, a published port, egress, a cold boot                                                                                                                                                             |
| `images`          | `impz image build`, the image's files, ENV and WORKDIR, image rm                                                                                                                                                                              |
| `registry`        | `impz image build` from a TLS registry on a Docker network of its own, which impd lets builders reach: a tag the registry moved builds from the registry's content, fetched by digest; a multi-platform image builds from the host's platform |
| `checkpoints`     | checkpoint, restore (running and stopped), forks, deletion with the imp                                                                                                                                                                       |
| `disks`           | a disk past its image, grown while running, asleep and stopped; fsck after                                                                                                                                                                    |
| `sleep`           | idle sleep, wake by HTTP, API and WebSocket, memory kept, the WebSocket relay                                                                                                                                                                 |
| `scale`           | many imps under the RAM budget, LRU sleep, wake on request, an oversized imp refused                                                                                                                                                          |
| `restart`         | an impd restart re-adopts VMs; stopping the instance sleeps every imp                                                                                                                                                                         |
| `tailscale`       | an imp answers tailnet members, a tailnet request wakes it, a rule gives a member the API without a token                                                                                                                                     |
| `mcp`             | `impz mcp` over stdio: odd file paths, modes, a timeout's group kill                                                                                                                                                                          |
| `mcp-oauth`       | the public MCP route: a sign-in approved with a passkey, tools by scope, a revoked grant stopping a command                                                                                                                                   |
| `sessions`        | detach, attach after sleep, takeover, idle and busy sessions, kill                                                                                                                                                                            |
| `offsets`         | output offsets: a gap past the ring, exact after a wake, cold-boot causes, `wake: false`                                                                                                                                                      |
| `session-logs`    | session logs: 1 MiB kept past the ring, through a sleep and a wake to the exit, read with the imp stopped, kept through a restore                                                                                                             |
| `session-logs-rm` | a session started without log keeps none, and log-rm deletes the logs; outside the fast set                                                                                                                                                   |
| `services`        | `impz service` and `impz logs`: a service the proxy reaches, logs and a follow across a sleep, restarts, a reboot, `--http-port`, remove                                                                                                      |
| `ssh`             | `ssh`, `scp`, `sftp`, forwards, a VS Code-style SOCKS forward, the broker env, the firewall                                                                                                                                                   |
| `ssh-wake`        | a login wakes a sleeping imp, a refused one does not, a connection keeps it awake                                                                                                                                                             |
| `ssh-agent`       | `ssh -A`: `ssh-add -l` and a signed `git push` from the imp, the socket's owner and lifetime, no key in the imp                                                                                                                               |
| `reverse`         | `impz proxy --reverse` and `ssh -R`: a socket and a port on this machine from the imp, refusals, sleep and wake, keep-awake                                                                                                                   |
| `proxy`           | `impz proxy`: both loopbacks, a guest-loopback server, a half-close, an old agent, the tunnel cap                                                                                                                                             |
| `proxy-wake`      | a proxy connection keeps the imp awake and wakes it; a forced sleep resets it and the next one wakes the imp                                                                                                                                  |
| `cp`              | `impz cp` on a non-root image: owner, modes, symlinks, a 48 MiB round trip, a symlink trap, an old agent                                                                                                                                      |
| `connectors`      | a secret through the broker: an API call, a git push, tunnels, an oauth secret's refresh, no secret in memory                                                                                                                                 |
| `dashboard`       | the web dashboard in headless Chromium: login, create, console, sleep, destroy                                                                                                                                                                |
| `https`           | a wildcard certificate from Pebble, an imp at `https://<name>.<domain>`, a wake                                                                                                                                                               |
| `tokens`          | scoped tokens: an exec token for some imps cannot touch another, the audit log, a removed token                                                                                                                                               |
| `egress`          | open, public, box and none policies: an allow-list, a refused name, the source check, a cut flow, a public imp's refusals                                                                                                                     |
| `networks`        | two imps on a network across open and box, names, a peer DNS port, a reset on leave                                                                                                                                                           |
| `ipv6`            | a /128 per imp, NAT66 and a routed /64, policies over IPv6, packet-too-big, a guest's router advertisement                                                                                                                                    |
| `cpu`             | CPU limits: half a core holds a busy guest, again after a sleep and a wake, `impz set` at once, `impz top`, `docker exec` after the cgroup move                                                                                               |
| `templates`       | `impz template`: copies of a running imp's disk, a new machine-id and ssh host keys per copy, kept after a reboot, rm                                                                                                                         |
| `boot-templates`  | a cold boot restored from a boot template: its own name, MAC, disk size and TCP ISN secret; a sleep and wake after                                                                                                                            |
| `inner`           | the inner container: PID 1 inside, signals, `kill -9 -1`, a memory hog, a reboot and the listeners after it, `rm -rf /`, a wiped root                                                                                                         |
| `socket`          | no Docker in the dev container: no `docker.sock`, no `/run/imp-docker` and no `docker` binary                                                                                                                                                 |
| `podman`          | the builder image that impd fetched by digest, and `impz image build` of a two-line Dockerfile, with an imp from the built image that holds the file the build wrote; the `podman` CI job runs it under Podman                                |
| `moves`           | `impz move` to a second instance on a Docker network: cold with a checkpoint, an abort, warm moves of an open and a box imp that keep tmpfs and processes and reach DNS, HTTP and the broker at once                                          |
| `moves-tailnet`   | `impz move` between two tailnet nodes: the real peer check on their tailnet addresses                                                                                                                                                         |
| `tailnet-names`   | per-imp tailnet names on the test tailnet: an imp's own name, which wakes it, and goes with it on a move; skips unless `IMP_E2E_TAILNET_NAMES=1`                                                                                              |
| `chaos`           | kills of impd, Firecracker and the container mid-operation; the watchdog; a full disk                                                                                                                                                         |
| `jail`            | the jailer: its own uid, no capabilities, seccomp, a memory cap; sleep, wake and re-adopt jailed; rollback and upgrade between jailed and unjailed                                                                                            |
| `memory`          | elastic memory: a guest grows under a gradual allocation, shrinks to its use, and a sleep unplugs spare memory first                                                                                                                          |
| `ksm`             | with KSM on the host (CI's runner only): two jailed guests merge the same pages, their Pss falls, the budget holds after they diverge; skips elsewhere                                                                                        |
| `backups`         | backups of running and stopped imps and checkpoints, restores, forget and prune                                                                                                                                                               |
| `backups-repo`    | an imp left out of backups, a stale lock, a corrupted pack, the database copy                                                                                                                                                                 |

The `registry` suite skips unless the registry's name resolves to that network's gateway
(`10.200.0.1` at port offset 0) and sudo needs no password.

```sh
scripts/test-e2e.sh                          # the acceptance set: every suite
scripts/test-e2e.sh --only fast              # the CI subset: every suite in FAST_GROUPS
scripts/test-e2e.sh --only checkpoints,sleep # named suites, run in the order above
scripts/test-e2e.sh --group 2                # one group of the CI subset, as one CI runner runs it
scripts/test-e2e.sh --clean                  # wipe the dev instance's data first
```

| Flag      | Effect                                                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--only`  | Comma-separated suites or sets. `acceptance` (the default) is every suite; `fast` is the CI subset.                                                         |
| `--group` | One of the groups the `fast` set splits into (`FAST_GROUPS` in `packages/e2e-harness/src/suites.ts`), from `1`.                                             |
| `--clean` | Logs the instance out of the tailnet, removes the container and wipes its data dir, and the moves suites' second host and its data dir.                     |
| `--reuse` | Keeps a running dev instance instead of restarting it with the run's settings. A run with a Headscale suite restarts it anyway, onto the run's new tailnet. |
| `--keep`  | Leaves the run's imps and fixture images in place for a look afterwards.                                                                                    |

The `acceptance` set is the definition of done: a missed timing limit, such as `E2E_MAX_NEW_MS`
(below), fails the run, where any other set only warns. For the https suite, the harness starts
Pebble, so the suite needs no domain. The suite reboots the instance with HTTPS on, then off again
([HTTPS](../guides/https.md#testing-with-pebble)). The `fast` set takes about 4.5 minutes, most of
it idle timeouts in the sleep suite and the jail suite's two reboots. The full set adds the suites
outside `FAST_GROUPS`; at its defaults the scale suite alone takes about 75 seconds.

The moves suites start a second instance, `<IMP_DEV_NAME>-mv-b`, with its data in
`<IMP_DEV_DATA>-mv-b`, and reboot the run's instance onto a network of their own and back. In the
moves suites, each of the two instances gets a 2 GiB RAM budget, so together they fit in the memory
that one instance of another run uses. On ZFS the second instance runs on the root dataset
`<IMP_ZFS_ROOT>-mv-b`, so two impds never share one dataset; `scripts/zfs-host-test.sh` makes it,
and a manual run makes it the same way (`zfs create -o mountpoint=legacy`).

The tailscale, egress and moves-tailnet suites need no secret: the harness starts a Headscale
tailnet of the run's own, and removes it at the end ([the e2e tailnet](./e2e-tailnet.md)). The
tailnet-names suite needs Tailscale itself, so it skips unless `IMP_E2E_TAILNET_NAMES=1`, and then
runs only on its own (`--only tailnet-names`), because one dev instance joins one control server. It
runs on [the test tailnet](./e2e-tailnet.md#the-test-tailnet), with its two OAuth clients in
1Password: the auth-keys client (`IMP_E2E_TAILSCALE_OAUTH_REF`, default
`op://$IMP_OP_VAULT/imp-e2e-test-tailnet-authkeys/client-secret`) and the services client
(`IMP_TAILNET_OAUTH_REF`, default `op://$IMP_OP_VAULT/imp-e2e-tailscale-services`, fields
`client-id` and `client-secret`). Run it with the vault set:

```bash
IMP_OP_VAULT=imp-e2e IMP_E2E_TAILNET_NAMES=1 scripts/test-e2e.sh --only tailnet-names
```

`IMP_DEV_NAME`, `IMP_DEV_PORT_OFFSET` and `IMP_DEV_DATA` pick the dev instance, as for
`scripts/dev/dev.sh`. `IMP_DEV_CONTAINER_CLI=podman` drives the dev container through Podman
([the dev instance's settings](../guides/configuration.md#dev-instance)). The suites that start
containers of their own, such as the registry, Headscale, Pebble and the moves suites' second host,
start them with Docker, so a Podman run takes only the suites that start none. These variables tune
a run:

| Variable                | Default | Effect                                                   |
| ----------------------- | ------- | -------------------------------------------------------- |
| `E2E_RAM_BUDGET_MIB`    | 6144    | impd's RAM budget                                        |
| `E2E_IDLE_TIMEOUT_S`    | 10      | impd's idle timeout                                      |
| `E2E_SCALE_COUNT`       | 30      | imps the scale suite creates                             |
| `E2E_SCALE_MEMORY_MIB`  | 512     | memory of each scale imp                                 |
| `E2E_SCALE_FILL_MIB`    | 256     | tmpfs each scale imp fills                               |
| `E2E_MAX_NEW_MS`        | 3000    | limit for `impz new` plus the first exec                 |
| `E2E_MAX_CHECKPOINT_MS` | 500     | limit for a checkpoint of a running imp, as impd logs it |
| `E2E_CHAOS_ROUNDS`      | 8       | fault rounds of the chaos suite, 3 to a test             |
| `E2E_CHAOS_SEED`        | random  | seed of the chaos suite; the log shows it                |

The scale suite needs the budget plus 2 GiB of free host memory, and free disk on the data volume
for a memory snapshot of each imp (count × memory). It restarts the instance with a 600 s idle
timeout, so the RAM governor, not idleness, decides which imps sleep; the suites after it keep that
timeout. On a smaller machine, lower the budget and the count, for example
`E2E_RAM_BUDGET_MIB=2560 E2E_SCALE_COUNT=12`. The count must exceed the number of imps that fit, or
the governor sleeps none and the suite fails at once: an imp restored from a warm boot template owns
about 280 MiB at the default sizes, so 9 fit in 2560 MiB, and a cold-booted one about 320 MiB.

The scale suite checks the memory that the Firecracker processes own against the budget. It reads
that figure, `Pss_Anon` + `Pss_Shmem`, from `smaps_rollup` without impd, and reports their full PSS,
which also has clean file pages the governor does not count
([what the governor measures](../architecture/lifecycle/ram-governor.md#what-it-measures)). A guest
grows past its boot reserve after admission, so memory use can exceed the budget until a governor
sleep ends.

An enforce sleep is a sleep that the governor starts because RAM is over the budget: its
`ImpChanged slept` event has `detail.trigger` `RAM over budget`. The governor checks the budget
every 5 s, and the suite samples impd's figure and the owned figure every 500 ms. From each sleep's
event, the suite works out when the sleep started: `detail.durationMs` plus `detail.prepareMs`
before the event's time. Memory use can drop under the budget for any reason. The suite fails when
either figure:

- goes over the budget by more than one imp's memory less its boot reserve
  (`IMP_BOOT_RESERVE_PERCENT`), which is how far a guest can grow after admission;
- stays over the budget for 5.5 s, with no enforce sleep started by then;
- is still over the budget after that enforce sleep ends.

The suite also fails when an enforce sleep takes more than 30 s.

The connectors suite runs a fake github.com on this machine, which the dev container reaches on its
default gateway. A dev instance reads `<IMP_DEV_DATA>/broker-test-upstreams.json` when it exists
(`IMP_BROKER_TEST_UPSTREAMS`):

```json
{ "ca": "-----BEGIN CERTIFICATE-----…", "upstreams": { "github.com": "https://172.17.0.1:9443" } }
```

The broker then sends granted requests for those hosts to the fake, and trusts `ca` next to the
usual roots: verification stays on. The suite writes the file and removes it when it ends.

A run writes `.cache/e2e/results.json`: each suite's verdict and time, and the timings the suites
measure. A suite file also runs on its own against a running instance:
`bun test --config=packages/daemon/e2e/bunfig.toml ./packages/daemon/e2e/journey-sleep-memory.test.ts`.

### Wake bench

`scripts/dev/bench-wake.sh` is a manual check, not part of the harness or CI. It runs
[`impz bench wake-young`](../guides/bench.md) at concurrency 1, which times wakes of an imp put to
sleep right after a cold boot, the case a host kernel before Linux 6.7 makes slow
([young guests](../architecture/lifecycle/sleep-and-wake.md#young-guests)). It fails when the median
wake passes `--limit-ms` (default 500):

```sh
scripts/dev/bench-wake.sh --cycles 3       # IMP_URL and IMP_TOKEN, or the saved login
```

The script names its imps `bench-wake-<run>-1-<n>`, where `<run>` is the run's ID, `1` is the
concurrency, and `<n>` counts from 0. A token limited to them needs the `manage` scope and the
pattern `bench-wake-*`:

```sh
impz token new wake-bench --scope manage --imps 'bench-wake-*'
```

A sleep first waits until the guest has been up for `IMP_SLEEP_MIN_GUEST_UPTIME_MS`. On a WSL2 host
with Linux 6.6.87, the median wake took 793 ms with that wait off (`0`), and 142 ms with the
default. On Linux 6.7 or later, both are fast. The report holds the host's kernel.

## Worktrees

Each checkout of the repo, the main one or a git worktree, runs a dev instance of its own: give it
an `IMP_DEV_NAME` and an `IMP_DEV_PORT_OFFSET`. Its host image is its own too. `scripts/dev/dev.sh`
tags it `imp-host:dev-<dir>-<hash>`, where `<dir>` is the checkout's directory name and `<hash>` the
first 8 hex characters of the sha256 of its path without symlinks. One worktree's build never
replaces the image under another's running instance or e2e run. `IMP_HOST_IMAGE` overrides the tag,
as CI does.

`dev.sh down` keeps the image, so the next `up` starts at once. Once a worktree is gone, its image
stays behind. `scripts/dev/dev.sh prune` removes the images whose checkout directory is gone and
that no container uses, and the untagged images that rebuilds leave, which keep the labels. It finds
them by two labels: the checkout's path (`imp.worktree`) and the machine's `/etc/machine-id`
(`imp.machine`), because Docker Desktop shares one daemon across WSL distros and devcontainers.
Without a machine id, a build gets no `imp.machine` label, so prune never removes it, and prune
itself stops with an error. For each checkout that is gone, prune removes only that checkout's own
tag, keeps every live checkout's image, and never touches an image without the labels.

An image built under an `IMP_HOST_IMAGE` override keeps that tag, and an image that `dev.sh` did not
build, such as CI's `imp-host:dev`, carries no labels, so prune leaves both. Remove such an image by
hand, with `docker image rm <tag>`.

## Daemon tests

The daemon's tests need no VM. `startTestImpd` in `packages/testing/src/stand-in/` starts impd
through the same startup as production, over an in-memory database and a stub VMM
(`packages/testing/src/stand-in/vm/build-stub-vmm.ts`). In a test, script what the next boot, wake,
sleep, stop or agent check does (succeed, fail, die or hang), hold a step until you release it, and
restart impd over the same database and VMs. In another package's tests, import the harness from
`@impz/testing/stand-in/start-test-impd`. To check that impd left no dead VM or lost snapshot on its
records, call `readBrokenInvariants`. It reads the records raw, because a read through the service
repairs what it finds.

After you add a migration, run `bun run render:db-schema`: kysely-codegen writes the daemon's typed
schema from a freshly migrated database, and `bun test` fails while the committed file differs.

After you change the agent protocol's schema, `proto/imp/agent/v1/agent.proto`, run
`bun run gen:proto`. It lints the schema with buf, then writes the agent's Go types (with
`protoc-gen-go` from the agent's `go.mod`, so Go must be on `PATH`), impd's TypeScript types and
`docs/reference/agent-protocol.md`. CI runs it again and fails while the committed output differs. A
further CI step compares the schema with main's under buf's `WIRE_JSON` rules and fails a change
that breaks the wire format, binary or JSON, such as a changed field number or JSON name. Run the
same check before you push with `bun x buf breaking --against '.git#branch=main'`.

After you change the page handler's stats file layout, `host/uffd-handler/stats-layout.json`, run
`bun run gen:uffd-stats`. It writes the handler's field numbers to
`host/uffd-handler/stats_layout.go` and impd's byte offsets to
`packages/daemon/src/vm/backends/firecracker/uffd-stats-layout.ts`, and `bun test` fails while
either committed file differs. Then rewrite `host/uffd-handler/testdata/stats.golden`, which no
command writes. It holds the bytes that `TestHandlerStatsWriteTheLayoutImpdReads` writes, and the Go
tests and impd's tests both compare against it. Make the bytes from that test's counts with the new
layout, for example with `xxd -r -p`, then run both tests. Expect: both pass.

The property tests use fast-check. On a failure it prints the seed and the path of the shrunk case.
Pass both to `fc.assert` as `{ seed, path, endOnFailure: true }` to replay the case.

## Dashboard tests

The [dashboard guide](../guides/dashboard.md#tests) covers its component tests and its Playwright
run.

## Git hooks

Lefthook installs the hooks with `bun install`.

- **pre-commit** fixes the staged files (oxlint, oxfmt, format-codemod, and shfmt on staged `.sh`
  files), then runs gitleaks on them. gitleaks and shfmt must be on `PATH`.
- **commit-msg** runs commitlint: conventional commits, lowercase, a header of 72 characters or
  fewer.
- **pre-push** runs one job at a time:
  - `lint:docs`, `lint:images`, and shellcheck over the shell that production code holds as text;
  - the shared baseline from `@zgeoff/chex`, which `lefthook.yml` extends from `node_modules`. It
    checks the format and the types of the whole tree, runs the docs checks that `check:docs` names,
    and lints and tests only the files the branch changes since its merge base with `origin/main`.
    rig leaves the dashboard's tests out, and CI runs them;
  - on a branch that changes the agent's, ksm-exec's, oci-fetch's or uffd-handler's Go, `gofmt` on
    the changed files and `go vet -p 1`, which keeps vet's memory within what a 2 GB imp can spare;
  - on a branch that changes `build-formula.sh`, `lint:formula`, which needs ruby on `PATH`.

  Every script the hook runs is one that `.github/ci.yml` lists or a shared check runs, so CI runs
  what the hook runs. The hook leaves type-aware lint, deadcode and the full test run to CI's
  `checks` and `unit` jobs, and the Go lint, vulnerability and dead-code gates to CI's `go` job.

## CI

Two workflows run the checks. `.github/workflows/pr.yml` runs on every pull request, and
`.github/workflows/main.yml`, named `Main`, runs on every push to `main`, once a day and on
dispatch. `.github/ci.yml` holds the settings that both read: the package scripts the `checks` job
runs, and when each slow test of `main.yml` runs.

A pull request runs these jobs. The `pr` job calls the shared `pr-gate.yml` and reports
`pr / checks`, the one required check of the workflow.

| Job      | What it runs                                                                                                                                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks` | The shared checks of `zgeoff/tools`: shell, actionlint, the workflow lint, the docs checks, the audit, the dependency gates, the commit lint and a secret scan. Then the scripts `.github/ci.yml` lists, with a read-only token.                                                                               |
| `unit`   | `bun run test` in one job, then the dashboard's tests and build, then `check:test-layout`.                                                                                                                                                                                                                     |
| `lanes`  | The small-filesystem tests and the `test:pebble`, `test:headscale`, `test:docker` and `test:pulumi` lanes. Every image they pull stays on the runner.                                                                                                                                                          |
| `go`     | In `agent/`, `host/ksm-exec`, `host/oci-fetch` and `host/uffd-handler`: `gofmt`, `go vet`, golangci-lint, govulncheck, deadcode, the tests; the agent's again as root with the `root` tag. Also the Dockerfile parser's difftest, the generated protocol code and the protocol's wire format against the base. |
| `eval`   | `nix fmt -- --check .` and the NixOS module's eval check.                                                                                                                                                                                                                                                      |
| `lint`   | zizmor over `.github/`, and hadolint over both Dockerfiles.                                                                                                                                                                                                                                                    |
| `pr`     | The gate: it fails when any job above failed or was cancelled.                                                                                                                                                                                                                                                 |

`breaking-change.yml` calls the shared workflow of the same name, and its job is a required check
too. `verify.yml` reports `verify / gate`. The required checks are `pr / checks`,
`breaking-change / breaking-change` and `verify / gate`.

The `checks` job runs these package scripts, from `.github/ci.yml`: `deadcode`, `format:check`,
`lint:full`, `lint:docs`, `lint:images`, `lint:formula`, `lint:shell-extensionless`, `verify:lint`,
`typecheck`, `ci:check-embedded-shell` and `ci:check-bun-pin`. The shared checks run the docs
checks, so `check:static` lists `check:docs` for a local run, and `.github/ci.yml` does not. The
shared shell check scans the tracked `.sh` files, so `lint:shell-extensionless` runs shellcheck and
shfmt over the three tracked shell scripts with no `.sh` name: `scripts/impz` and the two
`pulumi-resource-impz` launchers. Add a new one to that line in `package.json`. `chex ci-plan`
refuses `check:test-layout` in `.github/ci.yml`, so the `unit` job runs it as a step.
`ci:check-bun-pin` checks for one Bun version across the repo and the host image.

Through `check:docs`, the shared checks run the docs checks of `@zgeoff/chex`. `bun run lint:docs`
runs `scripts/ci/check-doc-citations.ts`, which fails on a `docs/` path or anchor cited outside
Markdown that does not resolve, such as a code comment that names a page a docs rewrite moved.
`chex links`, a shared check, fails on a broken relative link or anchor in a README or a page under
`docs/`. `bun run check:docs` runs `chex prose length links readmes skill`, which fails on a prose
fault, a README over its line limit or of none of the five kinds, or a skill fault, and only warns
on a `docs/` page over its cap.

On a push to `main`, `main.yml` runs `pick-tests`, which reads `slow-tests` in `.github/ci.yml` and
the files changed since the last passed run, then `checks`, then these jobs. Each one needs
`pick-tests` and `checks`, so a failed fast check skips them:

| Job                           | When it runs                         | What it runs                                                                                                                                                 |
| ----------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unit`, `lanes`, `go`, `eval` | always                               | The same jobs as in `pr.yml`.                                                                                                                                |
| `host-image`                  | always                               | The guest kernel, the system drive and the dev host image, stored as the `e2e-inputs-<sha>` artifact (below).                                                |
| `e2e`                         | when the VM tests' paths change      | The `fast` end-to-end set on real microVMs, in four groups on four runners (below).                                                                          |
| `zfs`                         | when the VM tests' paths change      | Real imps on a ZFS pool in three shards, and `scripts/test-zfs.sh` in one (below).                                                                           |
| `podman`                      | when the VM tests' paths change      | `scripts/run-podman-proof.sh`: the proof that an imp host runs with no Docker engine (below).                                                                |
| `arm64-guest`                 | always                               | The arm64 guest built on an arm64 runner, then the base image check and two boots of the Image under QEMU (below).                                           |
| `nix-vm`                      | when the NixOS module's paths change | The NixOS VM test, which needs KVM ([NixOS](../guides/nixos.md#test-it)).                                                                                    |
| `bootstrap`                   | when `deploy/` or the test change    | `scripts/test-bootstrap.sh --stub --zfs` ([Bootstrap a server](../guides/install.md#test-it)).                                                               |
| `release-build`               | always                               | The CLI and the Pulumi plugin for every platform, stored as `asset-dist-<sha>`; the npm packages packed, checked and smoked, stored as `npm-tarballs-<sha>`. |
| `cli-smoke`                   | always                               | Each of the CLI's four binaries, run with `--version` on a runner of its own platform.                                                                       |
| `release-assets`              | always, on a push                    | Every file a release attaches, with one `SHA256SUMS`, stored as `release-assets-<sha>`.                                                                      |
| `release-image`               | always, on a push                    | The host image a release ships, checked against that `SHA256SUMS` and pushed as `imp-host:sha-<sha>`.                                                        |
| `base-image`, `base-index`    | always, on a push                    | The base image for each architecture, checked and pushed as `imp-base:sha-<sha>-<arch>`, then joined into the index `imp-base:sha-<sha>`.                    |
| `e2e-images`                  | on the daily run                     | The images suite, which sits outside `FAST_GROUPS`.                                                                                                          |

A dispatch runs the same jobs on a branch, except `e2e-images`, which runs on the daily run only.
Run one slow test on a branch by hand, and name `host-image` too when the test is a VM test, because
those read what `host-image` stores:

```bash
gh workflow run main.yml --ref <branch> -f tests='host-image e2e'
```

The `release` job runs on a push only, after every other job passed or was skipped, and the
`attach`, `npm-publish`, `images`, `attest-images` and `tap` jobs follow it
([releasing](./releasing.md)). None is a required check, and no job of `main.yml` is. A third push
to `main` replaces a waiting run, so a merge can go without a run of its own: the next run tests a
newer commit that contains it.

`bun run audit` ignores one advisory by its ID. GHSA-86w9-cpqp-85rv is a flaw in node-forge's RSA
signature verification, and the locked node-forge has it. acme-client loads node-forge, but impd
uses only `acme.crypto`, which runs on Node's own crypto and never calls node-forge to verify a
signature. Keep the ignore only while acme-client loads a node-forge with the flaw.

`package.json` pins `source-map-js` to 1.2.2 through `overrides`, so every copy in the tree resolves
to it. Version 1.2.2 fixes GHSA-68fv-2mgg-jv7q, which reaches the dashboard through vite and
postcss.

On `main`, the `release` job makes releases ([releasing](./releasing.md)).

### The image mirror

The slow tests, the host image build and the headscale lane pull no image from Docker Hub, whose
anonymous pull limit failed seven main runs. Each image they pull comes from
`ghcr.io/zgeoff/impz-mirror/<docker hub path>:<tag>@sha256:<digest>`, the same digest as on Docker
Hub.

When you add or bump a mirrored reference, copy the image into the mirror before the pull request's
tests pull it, from a machine that is logged in to ghcr.io with write access:

```bash
bun run ci:mirror-images
```

`scripts/ci/mirror-images.ts` copies each image the mirror lacks from Docker Hub and fails when the
mirror then lacks the pinned digest. The first copy creates a package as private: make it public in
its package settings, so a runner pulls it with no login. After the change merges,
`mirror-images.yml` does the same from `main`, with `gh workflow run mirror-images.yml`; it refuses
any other ref, because its job holds `packages: write`. Renovate looks each mirrored image up on
Docker Hub, so it bumps a reference, and the mirror fills when you run the script for that branch.

### The e2e job

The `fast` set runs in four groups (`FAST_GROUPS` in `packages/e2e-harness/src/suites.ts`), one
`e2e` matrix row per group, each on its own runner. No job gates them: the run's own result is the
result, and the `release` job waits for every group.

The `host-image` job builds the groups' inputs once per run, with the composite action
`.github/actions/e2e-build`:

1. the guest kernel and the system drive from the `system-files` stage, with the release's GitHub
   Actions cache (scope `system-files`): the kernel rebuilds only when `kernel/build.sh`,
   `kernel/version` or the kernel config files change, or after GitHub evicts the cache (7 days
   unused, or the repo's 10 GB quota). A cold kernel build takes about 10 minutes, so the job's
   timeout is 25 minutes.
2. the dev host image as `imp-host:dev`, with a cache of its own (scope `imp-dev`).

Only a push run on `main` writes these caches; a dispatch on a branch only reads them. The job
stores the kernel, the system drive and the saved image as the `e2e-inputs-<sha>` artifact, named
for the commit, for 14 days. Each `e2e`, `zfs`, `podman` and `e2e-images` job downloads that
artifact and loads the image, and sets `IMP_HOST_IMAGE=imp-host:dev` and `IMP_HOST_IMAGE_READY=1`,
so `scripts/dev/dev.sh` uses that image instead of building it again.

Each group boots real Firecracker guests on a standard `ubuntu-24.04` runner (4 cores, 16 GB), which
exposes `/dev/kvm`. `scripts/ci/check-kvm.sh` runs first, so a runner without KVM fails in seconds
with the reason. The job then runs `scripts/test-e2e.sh --group N` with `E2E_RAM_BUDGET_MIB=4096`,
`IMP_DEFAULT_MEMORY_MIB=1024` and its data dir in an XFS image file on the runner's `/mnt` disk. No
workflow holds a Tailscale secret: group 4's tailnet suites join the Headscale tailnet that the
harness starts, and a missed timing limit only warns. The host networking tests run in group 2 only
(`HOST_TESTS_GROUP`). The dashboard suite installs the Chromium headless shell that the locked
Playwright pins.

The ZFS suites run in three `zfs` matrix rows, each on its own runner. Each shard loads the same
inputs, caps the ZFS ARC at 1 GiB, and runs the suites in its matrix row on a pool in a sparse file
through `scripts/zfs-host-test.sh`. The backups suites and the moves suite run in these shards
alone, so real VMs move between two ZFS hosts there. One shard also runs `scripts/test-zfs.sh`. Each
shard's job summary shows its ZFS timings, and its `zfs-e2e-results-N` artifact holds the logs and
`results.json`, where each backup test reports the split of its time.

After a pass, a failure or a timeout, each group saves an `e2e-results-N` artifact (14 days):
`results.json`, `metrics.jsonl`, `impd.log` (the dev container's whole log) and the dashboard
suite's Playwright traces and screenshots. A failed suite also prints the last 40 lines of impd's
log inline. Download one with `gh run download <run-id> -n e2e-results-1`.

The job runs on GitHub-hosted runners, which have KVM. A self-hosted runner for it must be ephemeral
and dedicated, run the job only on push to `main`, never on pull requests, and never be a host that
serves imps. The repo is public, so a pull request from a fork would get a privileged container with
`/dev/kvm` on that runner.

### Other workflows

In `pr.yml`, a newer push to a pull request cancels the checks of the older run. `main.yml` never
cancels a run that has started, and the release jobs queue. It replaces only a waiting run, as the
`main.yml` job table says.

`deploy/bootstrap.sh` is generated, so that a server downloads one file to install. Its sources are:

- the parts in `deploy/bootstrap/`;
- the functions in `deploy/lib/host-env.sh`, which `deploy/upgrade.sh` and the NixOS module also
  load with `source`;
- the units and the env template that the bootstrap installs.

`deploy/imp-host.args.json` holds the `podman run` arguments of imp-host, with the name and bridge
of the IPv6 network and the pipeline that reads the host's addresses. After an edit to any of these,
`bun run render:deploy` writes the unit, the network lines of `deploy/lib/host-env.sh` and
`bootstrap.sh`. `bun test` fails until it has (`scripts/render/render-imp-host.test.ts`), and so
does a hand edit to `bootstrap.sh`. The NixOS module reads the arguments file itself.

`.github/workflows/breaking-change.yml` fails a pull request that changes the protocol schema or the
CLI's `--json` schema without marking the change as breaking
([Breaking changes](./releasing.md#breaking-changes)). It calls the shared workflow, which runs
`cat` over both schema files at the head and at the base, and fails when the outputs differ and the
PR title has no `!` before its colon. It runs again when the title or body changes, and its job is a
required check.

The `e2e-images` job runs the images suite, which sits outside `FAST_GROUPS`, on a KVM runner with
the e2e groups' inputs. It runs on the daily run only, and a dispatch skips it even when it names
the job. To run the suite on a branch, use `scripts/test-e2e.sh --only images` on a KVM host.

The `arm64-guest` job runs on `ubuntu-24.04-arm`. It builds the arm64 kernel, agent, busybox and
system drive natively (`scripts/ci/build-arm64-guest.sh`, with the GitHub cache scope
`system-files-arm64`) with a 45-minute limit on that step. It then builds and checks the arm64 base
image, builds the user disk from it, and boots the Image twice under QEMU's `virt` machine with no
acceleration (`scripts/ci/smoke-boot-arm64.sh`), the second time from the user disk that the first
boot used. When the runner's user can open `/dev/vhost-vsock`, directly or through passwordless
`sudo`, the boot sends the agent the shutdown request and requires QEMU to exit with status 0.
Without that access, the boot never sends the shutdown request, and requires the console to show the
user disk mount and QEMU to exit with status 0 by itself, after the agent ends the guest. The job
summary shows which of the two ran. Either way, a kernel panic on the console fails the boot. The
`system-files-arm64` job of `reproducible.yml`, which you start by hand, runs
`scripts/release/check-reproducible.sh arm64` and compares three builds of the kernel and drive. To
build and boot the arm64 guest by hand, see [Guest kernel](./kernel.md#boot-the-arm64-guest).

`.github/workflows/reproducible.yml` runs `scripts/release/check-reproducible.sh` for x86_64 (the
guest kernel and the system drive rebuild to the same bytes). It takes two cold kernel builds, so it
runs by hand: `gh workflow run reproducible.yml`.

### The bench job

`.github/workflows/bench.yml` runs [`impz bench`](../guides/bench.md) on a KVM runner with the e2e
groups' caches. It is not a required check, and no pull request runs it: a workflow that runs on
pull requests also runs on each release PR, the release job merges a release PR only once every
check on it passes, and a comparison takes longer than the release job waits. It compares a baseline
with its own ref. On a push to a `bench/**` branch, the baseline is the parent of the branch's head,
and on a dispatch, it is the dispatch's `baseline` input (default `main`):

1. The job checks out the baseline beside the ref, and builds each side's kernel, system drive and
   host image, so each side boots its own guest agent and runs its own host binaries, such as the
   page handler.
2. `packages/daemon/bench/run-bench-arms.ts` brings up a dev instance from each side's checkout in
   turn, over one data dir, on the host image `imp-host:bench-baseline` or
   `imp-host:bench-candidate`. Each side's bench removes its imps when it ends. Each side first
   creates 3 imps that the bench does not time, so its boot template is ready before the timed run
   starts.
3. Each side runs once per round, in turn, so a slow stretch of the runner falls on both. The job
   summary holds a table of each side's p50, p95 and p99, and the change against the baseline. Each
   cell is the median over the side's rounds, the lower of the two middle rounds when the count is
   even, so it is a figure that one round measured. The `bench-results` artifact holds each run's
   JSON report and impd's log.

To compare a change, with `<change>` as a short name for it:

1. Commit the change as one commit on the code it changes. An empty commit
   (`git commit --allow-empty`) compares a ref with itself, which shows the runner's noise.
2. Push it to a branch under `bench/`: `git push origin HEAD:bench/<change>`.
3. Find the run with `gh run list --workflow bench.yml --branch bench/<change>`, and wait for it to
   end. Expect: the job summary holds the table.
4. Delete the branch: `git push origin --delete bench/<change>`.

A `bench/**` branch whose name holds `huge-pages` reserves a 2 MiB pool and runs impd with
`IMP_HUGE_PAGES=2M`. Such a branch first runs `packages/daemon/bench/measure-touched-pages.ts`,
which writes into a guest's memory, puts it to sleep, wakes it, reads the same memory back and puts
it to sleep again. At each sleep, the script prints two counts
([huge pages](../architecture/lifecycle/huge-pages.md#sleep)):

- the pool pages the guest held, which a 2 MiB sleep's diff writes in full;
- the 4 KiB pages whose bytes changed, which a dirty-page diff writes.

### The podman job

The `podman` job proves that an imp host runs with no Docker engine. It loads the e2e groups' inputs
on a KVM runner, and runs `scripts/run-podman-proof.sh` as root. The script fails at the first check
that does not hold, with the reason, and at the end prints every check it made:

1. It starts the dev instance under Docker, waits for impd to add its builder image and its default
   image, makes the imp `e2e-podman-keep` with a file in it, and records the builder image's id and
   digest.
2. It stops the instance, loads the host image into Podman (`docker save | podman load`), masks
   `docker.socket` and `docker.service`, and checks that `/var/run/docker.sock` is gone and that
   `docker info` reaches no engine.
3. It starts the instance under Podman on the same data dir, and checks that the container has no
   Docker socket and no `docker` binary, that it runs with no pids limit, that it can make device
   nodes where an image unpack writes them, that impd lists `e2e-podman-keep` with its file intact,
   and that the builder image keeps its id and digest, so impd did not fetch it again.
4. It starts a second instance under Podman on a fresh data dir, `<data>-fresh`, and waits for impd
   to fetch its builder image there, with Docker masked.
5. It runs `scripts/test-e2e.sh --only socket,podman` on that instance.

The script masks Docker for good, so it refuses to run unless `CI=true`. The job uploads an
`e2e-results-podman` artifact with impd's log under Docker (`impd-docker.log`) and under Podman
(`impd.log`).

## Branch rules

`.github/rulesets/main.json` protects `main`: `pr / checks`, `breaking-change / breaking-change` and
`verify / gate` must pass, changes arrive through a squash-merged pull request, and the branch
cannot be deleted or force-pushed. A repository admin can bypass it only to merge a pull request,
never to push to `main`. The ruleset is applied on GitHub as `main protection`.
