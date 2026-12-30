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
- Put a job that runs in both workflows, such as `bun`, `lanes`, `go` and `eval`, in both files with
  the same steps. `ci-settings.test.ts` fails when the two copies differ.
- Run the unit suite in the `bun` job as shards, one step each, and give each step the
  `diet --budget 1792M` cap. Under `ci-design` you shard tests only to fit the test budget. Here,
  shard them for memory too: a bun test worker keeps every module it loads, so one run of all the
  files on two workers went over the cap near its end, and now and then so did a run of half of
  them. Add a shard, in both workflows, when the peak that diet prints at the end of any shard
  passes 1.5 GB. The random seed alone moved a shard's peak by 0.3 GB and more, from 1.5 GB on a
  passing run to the 1.8 GB cap on a failing one.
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
