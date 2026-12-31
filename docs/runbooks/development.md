# Development

Run the local checks for the files you changed before you push. Give each checkout its own dev
instance before you boot imps or run end-to-end tests. Use a KVM host to check changes that affect
real guests. To reproduce a CI failure, use the failed job's command and setup.

## Worktrees

1. Install the workspace dependencies with `bun install`. The install also sets up Lefthook.
2. In the shell where you run the dev tools and tests, set a distinct `IMP_DEV_NAME`,
   `IMP_DEV_PORT_OFFSET` and `IMP_DEV_DATA` for the checkout.
3. On an x86-64 Linux dev host with Docker, Buildx and KVM, build the guest kernel with
   `kernel/build.sh` or set `IMP_KERNEL` to an existing build. Run `scripts/dev/dev.sh up`. Expect a
   container with the checkout's host image and an API on the port that matches your offset.
4. Run `scripts/dev/dev.sh down` before removing the worktree. You can bring the instance back with
   its data and image. After you remove the worktree, run `scripts/dev/dev.sh prune` from a
   remaining checkout to clear unused Docker images for removed worktrees and dangling images from
   rebuilds. Check custom `IMP_HOST_IMAGE` tags separately before removing them.

## Checks

1. Install `sqlite3` for the database restore tests. Run the TypeScript and unit checks from the
   repo root.

   ```sh
   bun run typecheck
   bun run lint
   bun run test
   ```

2. Run the checks for the area you changed. If a check skips, rerun it in an environment that can
   test your changes.

   | Change                                                                  | Command                                                                                                                           | What to check                                                                                                                                 |
   | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
   | Docs or a citation to docs in code                                      | `bun run check:docs` and `bun run lint:docs`                                                                                      | Fix prose and broken links or citations.                                                                                                      |
   | Format or exports                                                       | `bun run format:check` and `bun run deadcode`                                                                                     | If Knip flags an export that only tests use and the tests need it, mark it `/* @internal */`.                                                 |
   | Host networking                                                         | `IMP_HOST_TESTS=required bun run test:host`                                                                                       | Run where you can create network namespaces and exercise the host firewall.                                                                   |
   | ACME, Tailscale enrollment, Docker build context or the Pulumi provider | `bun run test:pebble`, `bun run test:headscale`, `bun run test:docker` or `bun run test:pulumi`                                   | Use the matching lane. Check the corresponding workflow for its tools and setup.                                                              |
   | Free-space accounting                                                   | `IMP_TEST_SMALL_FS=<mount-path> bun run test:small-fs`                                                                            | Use a small, disposable XFS mount. To create one the way CI does, use `ci:small-fs-tests` with a scratch directory in `RUNNER_TEMP` and sudo. |
   | Homebrew formula or example images                                      | `bun run lint:formula` or `bun run lint:images`                                                                                   | Check the generated Ruby or the pinned base and downloads.                                                                                    |
   | Workflows or Dockerfiles                                                | `actionlint`, `bun run ci:check-workflows`, or the zizmor and hadolint steps in [pull request CI](../../.github/workflows/pr.yml) | Use the CI config and linter pins.                                                                                                            |
   | NixOS                                                                   | `nix fmt -- --check .` and the [NixOS tests](../guides/nixos.md#test-it)                                                          | Use KVM for the VM test.                                                                                                                      |

3. For a Go change, run `gofmt -l .` and `go vet ./...` from the changed Go module. Expect gofmt to
   print no filenames and vet to pass. Run `go test ./...` in a changed host module or
   `scripts/test-go.sh` from the root for the guest agent's race tests.
4. Run the [dashboard checks](#dashboard-tests) for UI changes. Run the
   [end-to-end harness](#end-to-end-tests) for lifecycle, guest agent or host changes.
5. Keep `bun run lint:full` in CI. On a 2 GiB host, leave `bun run check` and the heavier Go checks
   to CI too. If a run hits its memory limit, check the failed job before retrying.

## Daemon tests and generated files

1. To exercise daemon behavior without KVM, start impd with the stand-in from
   `@impz/testing/stand-in/start-test-impd`. Script the VM or agent outcome you need. Use
   `readBrokenInvariants` when you need to inspect the records before a service read can repair
   them. To replay a fast-check failure, pass its printed seed and path to `fc.assert` with
   `endOnFailure: true`.
2. Regenerate output after you edit its source. Review and include the generated diff.

   | Source change                                                          | Command from the repo root | Expected output                                                                                                                                                                      |
   | ---------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | Database migration                                                     | `bun run render:db-schema` | The daemon's typed schema matches a freshly migrated database.                                                                                                                       |
   | Guest agent protocol                                                   | `bun run gen:proto`        | Go and TypeScript types and the protocol reference match the schema. Check compatibility with `bun x buf breaking --against '.git#branch=main'`.                                     |
   | Page handler stats layout                                              | `bun run gen:uffd-stats`   | Go field numbers and TypeScript offsets match the layout. Update the shared `host/uffd-handler/testdata/stats.golden` bytes from the Go test's counts, then run both readers' tests. |
   | Deployment arguments, bootstrap sources, bundled units or env template | `bun run render:deploy`    | The generated bootstrap and any affected host unit and network defaults match their sources.                                                                                         |

## Dashboard tests

1. Start the [worktree dev instance](#worktrees). Run `bun run build:dashboard` from the root.
   Expect the build in `apps/dashboard/dist`. Open `/ui/` on the instance. See
   [dashboard login](../guides/install.md#open-the-dashboard) and
   [caller identity](../architecture/access/authorization.md#caller-identity).
2. For live UI edits, run `bun run --cwd apps/dashboard dev` with the same `IMP_DEV_PORT_OFFSET`.
   Open `http://localhost:5173/ui/`. Vite forwards API, auth and exec requests to dev impd and
   preserves the browser's Host header for the origin check.
3. Run `bun run test:dashboard` separately from the root unit tests because the dashboard tests
   register a DOM. Expect the component tests to exercise the app through impd with stand-in host
   dependencies.
4. Run `scripts/test-e2e.sh --only dashboard` for the complete browser check. To run Playwright
   outside the harness, start dev impd and build the dashboard first. Set `IMP_URL` for the instance
   and pass its token through the environment.

   ```sh
   bun run --cwd apps/dashboard e2e:install
   IMP_TOKEN="$(scripts/dev/dev.sh token)" bun run --cwd apps/dashboard e2e
   ```

   Expect Chromium to log in, create an imp and use its console. Chromium then puts the imp to
   sleep, destroys it and logs out. The test skips without `IMP_TOKEN`. Look in
   `apps/dashboard/.test-results` for failure traces and screenshots.

## End-to-end tests

1. On Linux with working KVM, use a disposable dev instance. The harness can reboot or recreate the
   instance and start fixtures. Check the data directory before using `--clean` because the flag
   wipes the instance and move fixture data.

   - Follow the [worktree setup](#worktrees) for Docker. Use Docker for suites with Docker fixtures.
   - Without a Docker engine, load the host image into rootful Podman. Export
     `IMP_DEV_CONTAINER_CLI=podman`, start the instance and run
     `scripts/test-e2e.sh --only socket,podman`.

2. Run `scripts/test-e2e.sh --help` for current suites, groups and settings. Use
   `scripts/test-e2e.sh --only checkpoints,sleep` to rerun specific suites or
   `scripts/test-e2e.sh --group 2` to reproduce a CI group. Run `scripts/test-e2e.sh` for the
   acceptance tests with timing limits enforced. For suite order, fixtures and journey filenames,
   see [the suite definitions](../../testing/e2e-harness/src/suites.ts).
3. Prepare the host and fixtures for the suites you run.

   - For Headscale, follow the [end-to-end tailnet runbook](./e2e-tailnet.md). For per-imp names,
     set up the [test tailnet](./e2e-tailnet.md#the-test-tailnet), then run
     `IMP_OP_VAULT=imp-e2e IMP_E2E_TAILNET_NAMES=1 scripts/test-e2e.sh --only tailnet-names`.
   - For `scale`, leave RAM above the daemon's budget and disk space for guest memory snapshots. If
     you lower the budget and guest count, keep more imps than fit in the budget so the
     [RAM governor](../architecture/guests/memory.md#which-imps-can-sleep) puts an imp to sleep. To
     reuse those guests, run `restart` after `scale` in the same harness run.
   - For a move test, allow room for both dev instances. On ZFS, use the ZFS host harness to create
     separate datasets for the two daemons. Use that harness for the ZFS-only `moves-sets` and
     backup journeys too. See [moves](../architecture/storage/moves.md).
   - To set up a connector test upstream by hand, use `broker-test-upstreams.json` in the dev data
     directory. Map granted hostnames to fixture URLs under `upstreams` and set `ca` to the
     fixture's CA certificate. Keep certificate verification on.

4. Read `.cache/e2e/results.json` for suite results and timings. If a journey fails, check the end
   of the impd log, including the fixture host's log for a two-host journey. To rerun a single
   journey on an instance with its fixtures in place, use the e2e Bun config.

   ```sh
   bun test --config=services/daemon/e2e/bunfig.toml ./services/daemon/e2e/journey-sleep-memory.test.ts
   ```

## Check the Dockerfile parser

1. When you change the Dockerfile frontend pin, identify the BuildKit commit for the pinned frontend
   build. Update the Go parser dependency from `scripts/dockerfile-difftest/` with
   `go get github.com/moby/buildkit@<commit>` and `go mod tidy`. Use the Go version in that module's
   `go.mod`.
2. After changing the pin or the parser, run `bun scripts/dockerfile-difftest/run.ts` from the repo
   root. The PR and main Go jobs run the same check with seed 1. Expect a summary with no failing
   differences in accepted Dockerfiles or their pinned copies. See
   [image disks](../architecture/guests/boot.md#image-disks) for why the two parsers must agree.
3. To reproduce a failure, rerun with its seed and file count. For example, run
   `bun scripts/dockerfile-difftest/run.ts --seed 7 --count 200000`. Use the reported Dockerfile to
   check where the parsers diverge. If impd refuses a file that BuildKit accepts, the check reports
   the difference as non-failing.

## Git hooks

1. Install the workspace and keep gitleaks, shfmt and shellcheck on `PATH`. The pre-commit hook can
   format staged files and scans them for secrets. Review the resulting diff. The commit message
   hook checks the Conventional Commit header.
2. Push after the pre-push hook passes. The hook checks docs, formatting, types, embedded shell and
   the changes since the merge base with `origin/main`. For changed Go files it checks format and
   runs `go vet -p 1`. Have Ruby available when you change the formula. Read
   [the hook configuration](../../lefthook.yml) to reproduce a failed command.

## CI

1. Open a PR and check `pr / checks` and `breaking-change / breaking-change` before squash merging.
   Open any failed job in the [pull request workflow](../../.github/workflows/pr.yml) to find its
   command and prerequisites. The `bun` job runs the unit suite under a memory cap, then tests and
   builds the dashboard.
2. For a VM check on a branch, dispatch the [main workflow](../../.github/workflows/main.yml) and
   include `host-image` for the shared guest and host image inputs.

   ```sh
   gh workflow run main.yml --ref <branch> -f tests='host-image e2e'
   ```

   For a push to `main`, look up which paths trigger each slow job in
   [CI settings](../../.github/ci.yml). If a queued run was replaced, look for the next run that
   includes your commit. To check image builds on a branch, run `scripts/test-e2e.sh --only images`
   on a KVM host. CI's `e2e-images` job runs on the daily schedule.

   The `chaos` suite kills VMs and impd at random, and runs only when you name its job:

   ```sh
   gh workflow run main.yml --ref <branch> -f tests='host-image e2e-chaos'
   ```

3. Download the artifact for the failed runner. For a fast group, use
   `gh run download <run-id> -n e2e-results-1`, substituting the group number. Check the suite
   results, metrics and impd log. For the dashboard, check the Playwright failure traces and
   screenshots. Group 2 also runs the host networking tests and reserves huge pages.
4. For a ZFS failure, look at the shard summary and `zfs-e2e-results-<shard>`. To repeat the backend
   tests, run `scripts/test-zfs.sh` with `IMP_ZFS_RESTORE_SHARD` set to the shard number. All three
   shards run restore tests. Only shard 1 runs the other backend tests. CI splits the ZFS-only VM
   suites across shards 1 and 2. Shard 1 also runs the lifecycle and disk suites. CI runs the
   checkpoint, sleep and boot-template suites on ZFS in a third shard. For a VM suite, run
   `scripts/zfs-host-test.sh` with the failing shard's settings from the workflow.
5. For a Podman failure, compare the Docker and Podman daemon logs in `e2e-results-podman`. Use a
   disposable runner to reproduce the failure because `scripts/run-podman-proof.sh` masks the Docker
   service and socket. Follow the workflow's root setup with `CI=true`. Expect the script to verify
   retained state and test a fresh Podman instance.
6. For bootstrap changes, run `scripts/test-bootstrap.sh --stub --zfs` as in the bootstrap job. See
   [the install guide](../guides/install.md#test-it).

### Check the arm64 guest and reproducible builds

1. Run `kernel/build-arm64-guest.sh` and `kernel/smoke-boot-arm64.sh` to build and boot locally. For
   the CI build, inspect `arm64-guest` in the main workflow. Expect the native build and arm64 base
   image check to pass before QEMU boots twice with the same user disk. Check the job summary for
   the shutdown method and the console for a panic or a user disk mount failure.
2. Run `gh workflow run reproducible.yml --ref <branch>` to check both architectures. Expect
   matching hashes for each architecture's guest kernel and system drive across two cold builds and
   a cached build with an unrelated source edit.

## Run benchmarks

1. Point `impz` at a disposable host. Benchmark guests compete for RAM with other imps and may make
   the governor sleep idle guests. Use `impz bench --help` to choose the workload. If you use a
   scoped token, grant `manage` on the benchmark's name prefix followed by `*`.
2. Run `impz bench > bench.json` to save the report. The CLI times the request after preparing each
   guest.

   | Scenario     | Before timing                                                                                 | What the client times           |
   | ------------ | --------------------------------------------------------------------------------------------- | ------------------------------- |
   | `create`     | Remove any imp the CLI created at that name during the run.                                   | Create and boot the imp.        |
   | `wake`       | Put the imp back to sleep after it wakes. For a fresh imp, put it to sleep and wake it first. | Wake the imp again.             |
   | `wake-young` | Cold-start the imp and put it to sleep.                                                       | Wake the recently booted guest. |
   | `restore`    | Ensure the imp is awake and take or reuse its checkpoint.                                     | Restore the checkpoint.         |
   | `sleep`      | Ensure the imp is awake.                                                                      | Force it to sleep.              |

3. Use client percentiles to compare round-trip latency and `impd p50` to compare daemon durations
   from events. Inspect `arrange` failures separately from errors in the timed requests. For sleep,
   find the median memory file size in the table. Check the cleanup errors to see which guests
   remain.
4. To compare builds, alternate repeated runs on the same host. Match the guest image, memory,
   concurrency and delays. Check boot-template readiness, huge-page pool space and awake guest
   counts in the reports. Warm both builds the same way or start both cold. When measuring wake from
   a warmed 2 MiB snapshot, use `--asleep` to give prefetch time to finish. Check the impd log to
   see whether prefetch completed before the wake.
5. To check for a slower wake after a cold boot, run `scripts/dev/bench-wake.sh --cycles 3` with the
   target's CLI credentials. With a scoped token, use the `bench-wake-*` pattern. Compare the median
   with the script's limit and record the host kernel.

### The bench job

1. Dispatch [the bench workflow](../../.github/workflows/bench.yml) with your candidate and baseline
   refs, or push a single comparison commit to `bench/<change>`. On a push, CI compares the head
   with its parent. Use an empty comparison commit to measure runner noise.
2. Read the job summary for p50, p95 and p99 and the change from baseline. CI builds each side's
   guest and host inputs and alternates warmed rounds on one runner. CI reports the median across
   rounds for each figure. Download `bench-results` for the individual JSON reports and logs.
3. For a 2 MiB comparison, enable the dispatch's huge-page input or use a branch name containing
   `huge-pages`. Read `touched-pages.json` in the artifact to compare the pool pages saved with the
   4 KiB pages whose bytes changed. See
   [guest memory](../architecture/guests/memory.md#huge-pages-and-priority-ram).
4. After a branch-triggered comparison, delete the temporary remote branch once you have the results
   and no longer need the ref.
