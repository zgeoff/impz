---
name: project-ci-design
description:
  "imp's test budget and required checks, the ci-design rules it replaces (its own jobs beside the
  shared checks.yml, and unit-test shards for memory), and how a new job becomes a required check.
  Load it beside ci-design before you add or change a workflow, a job or a step in this repo."
metadata:
  kind: rule-set
---

# imp CI design

## Facts

| Fact            | Where                                                                                                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test budget     | 3 min, the median of the scripts step in `checks`, as `ci-design` defines it                                                                                                        |
| Required checks | the `required_status_checks` rule in [`.github/rulesets/main.json`](../../../.github/rulesets/main.json); `gh api repos/zgeoff/impz/rules/branches/main` shows what GitHub enforces |

## Departures

- Add each CI job to one of imp's own workflows in
  [`.github/workflows/`](../../../.github/workflows/): [`pr.yml`](../../../.github/workflows/pr.yml)
  for a job that fits the pull request's 5-minute run, and
  [`main.yml`](../../../.github/workflows/main.yml) for a slow test. In the Jobs section of the
  `ci-design` skill, a repo with no jobs of its own calls `checks.yml` alone. imp adds jobs between
  `checks` and `pr`, because the shared workflow has no input for what imp's jobs need: KVM for the
  microVM suites, Docker, Go, root for the host networking lane, and a ZFS pool.
- When the main run repeats a `pr.yml` job on the merged tree, such as `bun`, `lanes`, `go` and
  `eval`, put the job in `main.yml` too, with the same steps. `ci-settings.test.ts` fails when the
  two copies differ.
- Run the unit suite in the `bun` job as three shards, one step each, and give each step the
  `diet --budget 1792M` cap. Under `ci-design` you shard tests only to fit the test budget. Here,
  shard them for memory too: a bun test worker keeps every module it loads, so a shard's peak grows
  with the files in it. When a `bun` job's log shows a shard's diet peak of 1.6 GB or more, add a
  shard to both workflows in one pull request, and change the count in this rule.
- Keep the `lint` job in `pr.yml`, which runs zizmor over the workflows and hadolint over the
  Dockerfiles. The shared `checks.yml` runs neither.
- Give each job of `main.yml` that is not a gate or a release job an entry under `slow-tests` in
  [`.github/ci.yml`](../../../.github/ci.yml). A VM test reads what `host-image` stores, so when you
  dispatch `main.yml` with its `tests` input to run a VM test, name `host-image` beside it.

## The required checks

- Require `pr / checks` and `breaking-change / breaking-change`, in the `required_status_checks`
  rule of the ruleset. A job of `pr.yml` joins `pr / checks` by going in the `needs` of the `pr`
  job, with no ruleset entry.
- Rename a gate and its ruleset entry in the same pull request. Otherwise GitHub waits for a check
  that never reports.
- Require no job of `main.yml`. Add a slow test as a job of `main.yml` with its `slow-tests` entry,
  and add it to the `needs` of `release`.
- Put a push-only job that builds what a release ships, such as `release-image`, in the `needs` of
  `release`. Put a push-only job that acts on the release, such as `attach`, after `release`, behind
  its release condition.
