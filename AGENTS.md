# Agent Guidelines

imp gives you small Linux computers. Each one is a Firecracker microVM with real root, its own
kernel and Docker inside. It sleeps when it is idle, and the next request wakes it with its disk and
memory as they were. Read [`docs/architecture/overview.md`](docs/architecture/overview.md) for how
the pieces fit, and [`docs/runbooks/development.md`](docs/runbooks/development.md) for the checks,
the end-to-end harness, worktree dev instances, the hooks, and CI.

## Vision

Aim every design, build and review decision at these goals:

- impz gives you discardable, resource-efficient sandboxes, on hosts you run.
- An imp is a real computer, with real root, its own kernel and Docker inside, and it boots any OCI
  image with nothing of impz in it.
- An imp sleeps when idle, holds no RAM while asleep, and wakes in about a tenth of a second with
  every process still running.
- An imp is cheap to make, fork, roll back and throw away, so you can let an agent loose in one.
- An agent in an imp works with your real accounts and services, through keys that stay on the host.

## Required reading

The rules a task needs are not repeated here. Load the skill for the work before starting it.

| Skill                | Load before                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| `code-style`         | writing, reviewing, or renaming any TypeScript — the shared function-naming rules    |
| `project-code-style` | the same, beside `code-style` — imp's domain verbs, and method names a library sets  |
| `testing`            | designing, writing, or reviewing tests                                               |
| `project-testing`    | the same, beside `testing` — imp's test commands, lanes and test utils               |
| `ci-design`          | adding or changing a workflow, a job or a step                                       |
| `project-ci-design`  | the same, beside `ci-design` — imp's test budget, required checks and workflows      |
| `docs-writing`       | writing or editing any committed prose: [`docs/`](docs/), READMEs, this file, skills |
| `skill-writing`      | writing or editing a skill                                                           |
| `cold-read`          | checking a skill you wrote or changed, before its PR                                 |
| `deslop`             | editing the prose of a skill you wrote or changed, before its PR                     |

When you write or edit a skill:

1. Load the `skill-writing`, `cold-read` and `deslop` skills from your agent's own install. This
   repo keeps no copy of them.
2. Do every step in the "Check it" section of the `skill-writing` skill. In its last step, tick the
   Deslop and Cold read lines of the PR template's `## Checks` section, each with the short hash of
   the commit you checked, and leave the chex line for CI.

## Repo structure

imp is one Bun workspace for its TypeScript, plus a Go module for the guest agent and one each for
the host's ksm-exec, oci-fetch and uffd-handler. Every package takes the name `@impz/<folder>`, and
one package imports another as TypeScript source, with no build step.

```text
agent/             the guest agent, in Go: imp-agent under cmd/
adapters/          the packages that reach one outside system
  client/          the typed client for impd's API, published as @impz/client
  local-tar/       local files as a tar, for impz cp and image build contexts
  process-bun/     the subprocess adapter for impd: runs a command, a streamed command and piped
                   streams with Bun.spawn
apps/              the programs a person or an agent runs
  cli/             impz, the command-line client
  dashboard/       the web dashboard that impd serves at /ui/
  pulumi/          the Pulumi provider that a pulumi up runs
libs/              pure code, with no I/O of its own
  agent-protocol/  impd's side of the guest agent's vsock protocol: frames, messages, error codes
  api/             the oRPC contract, schemas and exec stream framing of the control API
  durable/         the durable work library for any program on SQLite: an event log, operations
                   that resume or undo their steps after a restart, and reconcilers
  mcp/             the MCP server: imps, exec, files and checkpoints as tools
  shared/          pure helpers that know nothing about imp, and in src/test-utils/ the test
                   preload and the utils every package's tests share
services/
  daemon/          impd, the host daemon; e2e/ holds its end-to-end suites and their fixtures
testing/           the packages that only tests import
  e2e-harness/     the end-to-end and bootstrap harnesses that scripts/test-e2e.sh and
                   scripts/test-bootstrap.sh run, the ZFS lane runner that
                   scripts/zfs-host-test.sh starts, and the helpers the suites import
  testing/         @impz/testing: impd on its own stand-ins (test versions of its host
                   boundaries), published for other repos' tests
proto/             the agent protocol; bun run gen:proto generates the Go, TypeScript and
                   docs/reference/agent-protocol.md from it
host/              the host container image that runs impd; ksm-exec, the Go program that
                   starts Firecracker with its memory mergeable; oci-fetch, the Go program
                   that reads the builder image from its registry; and uffd-handler, the Go
                   program that serves a guest's pages on a restore onto huge pages
images/            the guest images that ship with imp
kernel/            the guest kernel build
deploy/            the systemd units, bootstrap and the NixOS module
scripts/           @impz/scripts, a private workspace package: the ci, dev, release and
                   render scripts, bench/ the scripts that the bench workflow, bench.yml, runs,
                   and in src/test-utils/ their test helpers
patches/           bun patches for third-party packages
docs/
  architecture/    how imp is built
  guides/          steps a user does
  reference/       generated reference
  runbooks/        operator and contributor procedures
```

## Consumers

imp is a standalone sandbox host, so name no product that uses it in its docs, code or tests. Put a
rule that only one consumer's deployment needs, such as the order in which that consumer and impd
upgrade, in that consumer's own repo. Here, state the general rule, and give an example consumer an
invented name.

## Packages

- Declare every external version once, in the root `workspaces.catalog`. In a package, write
  `"catalog:"` for an external dependency and `"workspace:*"` for an internal one.
- Pin exact versions, with no `^` or `~` ranges. `bun add` already saves exact versions, through the
  `exact` setting in [`bunfig.toml`](bunfig.toml); the rule is for hand-written edits.
- The `zgeoff/import-zones` options in [`.oxlintrc.json`](.oxlintrc.json) hold the package
  boundaries. When an import breaks one, read that entry's reason for the fix.
- Import a package by its name and an entry that its `package.json` exports, from any code in the
  repo, tests, scripts and e2e suites too. `no-restricted-imports` fails a path into another
  package.
- Put a test helper that another package needs in the `src/test-utils/` of the package whose code it
  starts, builds or fakes. Import it through that package's `./test-utils` export, such as
  `@impz/daemon/test-utils`. Put a helper that knows nothing about imp in
  `libs/shared/src/test-utils/`.
- Two packages depart from the standard folders. `libs/mcp` imports `@impz/client` from `adapters/`
  because its tools call impd through the client. `@impz/testing` is published, yet sits in
  `testing/` because only tests import it, in this repo and in others.
- impd's code in `services/daemon/src/` sits in one folder per layer. Take the order of the layers
  from the `daemon-layer-*` entries of `zgeoff/import-zones`. In a layer, import only from that
  layer and the layers below it. The composition root sits above every layer: `main.ts` and
  `start-impd.ts` at the top of `src/`, and `create-impd.ts` with its siblings in `src/impd/`. They
  build impd from the layers. Read the system clock and `fetch` only in `main.ts` and the
  `start-*.ts` files, which is where `start-impd.ts` creates impd's real outside dependencies, and
  pass them down. `start-impd.ts` also takes the command runners from `@impz/process-bun`, and
  passes them down: no other daemon file imports that package but a test. It passes `Bun.spawn` and
  `Bun.spawnSync` down too, to the code that starts a long-lived process or a one-off probe.
  `zgeoff/no-unported-call` fails a read of the clock, a call of `fetch`, or a call of `Bun.spawn`
  or `Bun.spawnSync` anywhere else in `apps/` and `services/`.
- The vm layer's folders, in `services/daemon/src/vm/`, follow the same rule among themselves: the
  `daemon-vm-folder-*` entries give their order, so no import cycle runs between two vm folders.
  Give a new vm folder a place in that order.
- The broker's folders in `services/daemon/src/network/broker/` follow the same rule: the
  `daemon-broker-folder-*` entries give their order, and `broker-service.ts` sits above them all.
- Two folders in `services/daemon/src/` are no layer: `core/` and `features/`. Put a feature of
  impd, such as leases, in its own folder in `services/daemon/src/features/`, with its rules,
  tables, routes and tests. In that folder, import only the folder itself, the types and helpers
  directly in `services/daemon/src/core/`, and packages. `daemon-feature-sealed` fails any other
  import, including one of another feature. A test may import the daemon's test utils.
- Change a feature in three places: its folder in `services/daemon/src/features/`, its folder in
  `libs/api/src/`, and the generated files. In its `libs/api/src/` folder, put the feature's
  contract, schemas, errors, error statuses, the fields it adds to an imp, and the mock values of
  those fields in `test-utils/`. The shared schemas, error lists and mocks are built from these, so
  leave them alone. After a change there, run `bun run render:protocol` and commit what it writes.
- To add a feature, write a `create…` function that takes the parts of `Core` it needs and returns a
  `Feature`, both from [`core/types.ts`](services/daemon/src/core/types.ts). Then add its lines in
  these places:
  - its `create…` and its routes in
    [`create-features.ts`](services/daemon/src/features/create-features.ts);
  - its contract, errors, error statuses and imp fields in `libs/api/src/<feature>/`, spread into
    [`caller-contract.ts`](libs/api/src/contract/caller-contract.ts),
    [`imp-errors.ts`](libs/api/src/contract/imp-errors.ts),
    [`imp-error-status-map.ts`](libs/api/src/contract/imp-error-status-map.ts),
    [`imp-schema.ts`](libs/api/src/schemas/imp-schema.ts) and, for the mock values,
    [`build-mock-imp.ts`](libs/api/src/test-utils/build-mock-imp.ts);
  - its group's router in [`create-router.ts`](services/daemon/src/surface/create-router.ts);
  - its group in `IMP_NAMESPACES` in
    [`api-audit.ts`](services/daemon/src/platform/audit/api-audit.ts), when its calls take an imp in
    `name`. No check fails without it, and the audit log then leaves the imp out.
- Change a feature's tables in the `migrations` of its `Feature`, which run in the order of their
  names. Never edit a released one. Give each table an `imp_id` column that references `imps(id)`
  with `ON DELETE CASCADE`, because no check fails a table without one.
- In a feature, refuse with a value from `buildRefused`, and check each result with `isRefused`: no
  check fails a refusal that you drop. Write the refusal's whole text in the feature, because the
  CLI, the dashboard and the MCP server print it as it is. When the text or the data depends on who
  asks, return both from `showTo`, and keep what only some callers may see out of `message` and
  `data`, which logs and other readers get.
- In a test outside a feature's folder, call the feature through the API client, and compare only
  the fields that the test is about, so a change inside the feature doesn't break the test.
- The agent's packages in `agent/internal/` sit in one folder per layer, and the `layer-*` depguard
  rules in [`agent/.golangci.yml`](agent/.golangci.yml) give the order and deny each upward import.
  Put a new package in its layer's folder, under that layer's rule. Two packages sit outside the
  folders: `proto`, whose path the generated Go code sets, belongs to the bottom layer, and
  `contract` holds the golden tests whose fixtures impd's tests read by path, so moving those
  fixtures breaks impd's tests.

## Commands

Find every check in [`docs/runbooks/development.md`](docs/runbooks/development.md). These are the
ones with a catch:

- Rerun the test files you're working on by naming them, such as `bun run test <file>`. The pre-push
  hook runs the related tests of the files you push, so don't run `bun run test:related` by hand
  first. Leave folders, lanes and whole suites to CI, because on a small host they are slow and can
  time out tests your change didn't break. A bare `bun test` skips the dashboard, whose component
  tests need a DOM, but runs every lane's files too. Run the dashboard with
  `bun run test:dashboard <file>`.
- `bun run lint` is plain oxlint. `bun run lint:full` adds the type-aware pass and the type check.
  oxlint runs both through `tsrs-lint` in tsgolint's place, because stock tsgolint runs out of
  memory on this repo on a 2 GiB host. The `tsrs` package ships `tsrs-lint`, and oxlint finds it on
  its own. `lint:full` sets `TSRS_FAST=1`, tsrs's fast mode. `bun run typecheck` runs `tsrs --fast`.
  Leave `lint:full` to CI: never run it locally.
- Before a push, you may run `bun run lint` and `bun run typecheck` over the whole repo.
- lefthook runs the checks in [`lefthook.yml`](lefthook.yml) before a commit and a push. Before a
  push it runs the chex baseline, which lints the files you changed, typechecks, runs their related
  tests and runs the docs checks. Fix what it reports. On a 2 GiB host, leave the other checks to
  CI, and leave `bun run check`, which runs every check, to CI too.
- For the Go agent, run `gofmt -l .` and `go vet ./...` in [`agent/`](agent/). golangci-lint,
  govulncheck and the race tests in [`scripts/test-go.sh`](scripts/test-go.sh) each need more than 2
  GiB, so leave them to CI on a 2 GiB host.
- For the Nix flake in [`flake.nix`](flake.nix), `nix fmt -- --check` checks the `.nix` files and
  `nix flake check` runs the NixOS module's checks. The VM check needs KVM.
- Each checkout runs a dev instance of its own through [`scripts/dev/dev.sh`](scripts/dev/dev.sh),
  so give a worktree its own `IMP_DEV_NAME` and `IMP_DEV_PORT_OFFSET`. After you remove a worktree,
  run `dev.sh prune` to remove its host container image.
