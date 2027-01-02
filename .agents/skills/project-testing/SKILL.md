---
name: project-testing
description:
  "imp's test facts beside the shared testing skill: which command runs which tests and what each
  needs, the lanes, the root preload's resets, ports, git and tmpfs in tests, and booting impd. Load
  it beside testing before you design, write, run or review a test in this repo."
metadata:
  kind: rule-set
---

# imp tests

## References

- [Preloads and utils](./references/preloads-and-utils.md): the root and dashboard preloads, how
  each kind of util releases its resource, and what a daemon `setupTest()` returns.
- [Stand-ins](./references/stand-ins.md): the kinds of stand-in and when to use each, booting impd
  and its harnesses, Bun's timer and transport facts, and the broker's test upstreams.
- [End to end](./references/e2e.md): writing a journey, the baseline reset, sets and groups, and
  host safety.
- [ZFS, NixOS, Go and CI](./references/zfs-nixos-go-ci.md): the ZFS fake or a real pool, the NixOS
  checks, agent Go timer and golden tests, and the CI facts a test change touches.

## Facts

| Fact       | Where                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lanes      | [`rig.config.ts`](../../../rig.config.ts): each lane's suffix, time limit and start hook; [`services/daemon/e2e/`](../../../services/daemon/e2e/) holds the e2e and zfs journeys                                                                                                                                                                                                               |
| Test utils | [`libs/shared/src/test-utils/`](../../../libs/shared/src/test-utils/) for a util that knows nothing about imp, then the `src/test-utils/` folder of the package, or the `test-utils/` folder of the feature or driver, whose code the util starts or fakes; [`testing/testing/src/stand-in/`](../../../testing/testing/src/stand-in/) holds `startTestImpd` and the stand-ins it boots impd on |

## Departures

- Never run journeys with `rig e2e` or `rig zfs`, as the testing skill's "Where each test runs"
  section would. A journey is one test file under `services/daemon/e2e/`, and it drives a dev
  instance: a running impd and its VMs. rig starts no dev instance. Run a suite through
  [`test-e2e.sh`](../../../scripts/test-e2e.sh) or
  [`zfs-host-test.sh`](../../../scripts/zfs-host-test.sh). `test-e2e.sh` brings up this checkout's
  dev instance through [`dev.sh`](../../../scripts/dev/dev.sh) and leaves it running, with or
  without `--keep`. `--keep` also leaves the run's imps in place. To run one journey alone, run its
  suite once with `scripts/test-e2e.sh --only <suite>`, then run the One end-to-end journey command
  in the table below on the instance it left.
- Keep each `test()` in a journey under 60 s, in place of the 15 s of the e2e lane in the `testing`
  skill's "Where each test runs" section. A journey drives a real VM. The `e2e` and `zfs` lanes in
  `rig.config.ts` exist only to hold the 60 s, which `zgeoff/max-test-timeout` reads.

## Commands and what they need

Each lane but `e2e` and `zfs` runs through its `test:<lane>` script in the root
[`package.json`](../../../package.json), which calls `rig <lane>`; `test:dashboard` runs the
dashboard package's own tests instead. End each file name of a lane with its suffix, such as
`.host.test.ts`. Pull no image in a headscale or pebble test: the start hook of those lanes pulls
the images before the first test.

Run a command only on a host that has everything in its Needs column. Otherwise, push your branch,
and read the result of the row's CI job: `bun`, `lanes`, `go` and `eval` are in
[`pr.yml`](../../../.github/workflows/pr.yml) and [`main.yml`](../../../.github/workflows/main.yml),
and the others in `main.yml` alone. Run a `main.yml` job on your branch with
`gh workflow run main.yml --ref <branch> -f tests='host-image <job>'`. Name `host-image` beside a VM
job, because it builds the host image that job boots.

| Tests                   | Command                                                                                | Needs                                                           | CI job   |
| ----------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------- |
| Unit                    | `bun run test <path>`; `bun run test` for all                                          | bash, git, jq, tar, truncate, e2fsprogs 1.47.1+ with libarchive | `bun`    |
| Dashboard components    | `bun run test:dashboard`                                                               | bash, tar                                                       | `bun`    |
| Agent Go                | `scripts/test-go.sh`                                                                   | Go from `agent/go.mod`                                          | `go`     |
| ksm-exec                | `cd host/ksm-exec && go test -race ./...`                                              | Linux 6.7 or later with KSM; the exec tests skip elsewhere      | `go`     |
| Agent Go, root-only     | `cd agent && sudo -E env "PATH=$PATH" go test -tags root -race ./...`                  | root, a writable cgroup2                                        | `go`     |
| uffd-handler, root-only | `cd host/uffd-handler && sudo -E env "PATH=$PATH" go test -tags root -race ./...`      | root                                                            | `go`     |
| Host networking lane    | `sudo env "PATH=$PATH" IMP_HOST_TESTS=required bun run test:host`                      | root, `nft`, `iptables`, `ip6tables`, `ip`, `ping`, `sysctl`    | `e2e`    |
| ACME issuer lane        | `bun run test:pebble`                                                                  | Docker                                                          | `lanes`  |
| Headscale join lane     | `bun run test:headscale`                                                               | Docker, and the network for the client's packages               | `lanes`  |
| Docker build lane       | `bun run test:docker`                                                                  | Docker with buildx                                              | `lanes`  |
| Small filesystem lane   | `IMP_TEST_SMALL_FS=<dir> bun run test:small-fs`                                        | a 4 GiB loop-mounted XFS at `<dir>`; a tiny tmpfs fails         | `lanes`  |
| VM end to end lane      | `scripts/test-e2e.sh [--only <suites> \| --group <1-4>] [--clean \| --reuse] [--keep]` | KVM, Docker; `--help` lists the suites and their needs          | `e2e`    |
| One end-to-end journey  | `bun test --config=services/daemon/e2e/bunfig.toml ./services/daemon/e2e/<file>`       | the dev instance a `test-e2e.sh --only <suite>` run left up     | none     |
| NixOS module evaluation | `nix build -L --no-link .#checks.x86_64-linux.eval`                                    | Nix with flakes                                                 | `eval`   |
| NixOS VMs               | `nix build -L --no-link .#checks.x86_64-linux.vm`                                      | Nix with the `kvm` and `nixos-test` system features             | `nix-vm` |
| ZFS on a real pool      | `sudo env "PATH=$PATH" scripts/test-zfs.sh`                                            | root, the zfs module, `zpool`                                   | `zfs`    |
| ZFS lane, host with VMs | `scripts/zfs-host-test.sh`, with `IMP_ZFS_SHARD=<n>/<count>` for one shard             | sudo, Docker, KVM, the zfs module                               | `zfs`    |

## Where a test lives

- Search the folders in the Test utils row of [Facts](#facts) before you write a test util, and put
  a new one in the folder that row names for it.
- Put a client or MCP server test that needs a real impd beside the module it tests, and boot impd
  by the rule in [Boundaries](#boundaries), from `@impz/testing/stand-in/start-test-impd`. Keep
  `@impz/daemon` and `@impz/testing` dev dependencies of `@impz/client` and `@impz/mcp`, so neither
  published build depends on impd.
- Put a test of the end-to-end or bootstrap harness in
  [`testing/e2e-harness/`](../../../testing/e2e-harness/). Such a test runs in the unit run, with no
  KVM. Keep [`services/daemon/e2e/`](../../../services/daemon/e2e/) for the journeys and their
  fixtures.
- Name a journey file by the rule at the top of the [End to end reference](./references/e2e.md).
- Test a guest's disk contents in a journey. A test impd runs no real guest, and its imp disks hold
  no filesystem.
- Give a Go test that needs root the `root` build tag.
- Put only the cases that need a lane's real system in the lane file, such as `<name>.host.test.ts`.
  Keep a case that needs none of it in `<name>.test.ts`.

## Lanes

- Expect the real-pool ZFS tests in the unit run to skip until `IMP_TEST_ZFS_ROOT` and
  `IMP_TEST_ZFS_DIR` are set, and the small-filesystem tests to skip until `IMP_TEST_SMALL_FS` is.
  [`test-zfs.sh`](../../../scripts/test-zfs.sh) sets the two ZFS variables for its pool.
- Skip a host networking test with `test.skipIf(!probeUnshare([...]))`, from
  [`probe-unshare.ts`](../../../services/daemon/src/test-utils/drivers/probe-unshare.ts). The test
  then skips where it can't make a network namespace, such as without root.
  `IMP_HOST_TESTS=required`, which CI sets, turns that skip into a failure.
- When you add a lane, declare it in `rig.config.ts` with its limit, its suffix when it differs from
  `.<lane>`, and a start hook when its system needs one. Add a `test:<lane>` script that runs
  `rig <lane>`, and add it to a CI job by the rules of the `project-ci-design` skill.
- Before you add or slow a ZFS-lane suite, read [CI](./references/zfs-nixos-go-ci.md#ci) for its
  shards.

## The root preload

- Set an `IMP_*` variable, which impd reads as a setting, with `updateEnv` from `@zgeoff/testing`
  before `setupTest()`. The [root preload](../../../libs/shared/src/test-utils/preload.ts) deletes
  each `IMP_*` variable the shell passed except those that select tests or require them to run.
  - `IMP_HOST_TESTS`
  - `IMP_TEST_SMALL_FS`
  - `IMP_TEST_ZFS_ROOT`, `IMP_TEST_ZFS_DIR` and `IMP_TEST_ZFS_RESTORE_SHARD`
- Expect every child process to inherit `NO_PROXY=*` from the root preload. That setting keeps Bun's
  `fetch` from sending a loopback request through the shell's `HTTPS_PROXY`. To send a child's
  requests through a proxy, clear `NO_PROXY` in that child's environment, or pass curl
  `--noproxy ''`.
- When state leaks from one test into the next, add its reset to an `afterEach` in the
  [root preload](../../../libs/shared/src/test-utils/preload.ts).
- Repeat a failing order with the `--seed=<n>` that the run prints. The root `bunfig.toml` runs
  files and tests in random order.

## Boundaries

- Start a stand-in server, a local test server in place of the remote one, for each of these
  requests, which MSW (Mock Service Worker) never answers:
  - a `fetch` to loopback or to a unix socket;
  - a request from a `node:http` client;
  - a WebSocket.

  Read why for each in [Kinds of stand-in](./references/stand-ins.md#kinds-of-stand-in).

- Look for a stand-in in [Stand-ins](./references/stand-ins.md) before you write one.
- Boot a real impd with [`startTestImpd`](../../../testing/testing/src/stand-in/start-test-impd.ts),
  which runs production's startup through `createImpd` on the stand-ins. Leave its
  `defaultDiskBytes` at 0: its stand-in storage copies each disk in full, and a 32 GiB disk takes
  minutes.
- Pass the stub clock of `startTestImpd` directly to each component that keeps a clock of its own.
  Find those components, and where the clock comes from, in
  [Booting impd](./references/stand-ins.md#booting-impd).

## Host resources

- Take ports from `claimFreePorts` in `@zgeoff/testing`. It holds each port until the test ends.
- Make the temporary folder of a test that needs FIEMAP or another disk feature under `/var/tmp`,
  which sits on disk. `tmpdir()` is a tmpfs on some hosts, and a tmpfs has no extents for FIEMAP to
  map. Make it with `mkdtemp`, and remove it in `onTestFinished`.
- Run git through the helpers in `@impz/e2e-harness/create-git-free-env`
  ([`create-git-free-env.ts`](../../../testing/e2e-harness/src/create-git-free-env.ts)). A git hook
  leaks `GIT_DIR`, and a child git then works on this checkout, whatever path you pass to `-C`.

## End to end

- Never run two suites at once on one dev instance. A suite is an entry in
  [`suites.ts`](../../../testing/e2e-harness/src/suites.ts) that lists journey files. The harness
  resets the instance after each journey, so the other suite loses its imps. Give each suite its own
  instance, with its own `IMP_DEV_NAME` and `IMP_DEV_PORT_OFFSET`.
- Follow the steps in [Writing a journey](./references/e2e.md#writing-a-journey).
