# The verify registry

The registry, [`create-verify-registry.ts`](../../../../scripts/verify/create-verify-registry.ts),
takes its globs from two files. To add a glob to a feature's `paths` or to `.ignore()`, as SKILL.md
directs, add it to one of the lists in these files:

- [`feature-paths.ts`](../../../../scripts/verify/feature-paths.ts) holds `featurePaths`, each
  feature's `paths`, and `ignoredPaths`, which the registry passes to `.ignore()`.
- [`core-paths.ts`](../../../../scripts/verify/core-paths.ts) holds `corePaths`, which the smoke
  features hold.

Write each glob relative to the repo root. Edit the rest of a feature, such as its name and summary,
in `create-verify-registry.ts`.

Name every package folder by hand, in `corePaths`, in a feature's own globs, in the `vm` list or in
`ignoredPaths`. Never add a glob over every package, such as `packages/**`, and never read a
`package.json` to find a feature's folders. A path that no list matches stays unmapped, so
`bun verify gate` fails on a new package until you place it.

## Features on `local`

When you change a core path, `bun verify gate` asks for a verdict on only the smoke features,
`api-lifecycle` and `mcp-scope`, which together show that impd starts on stand-in VMs, that an imp's
lifecycle runs, and that a service client signs in over MCP. When you change a path that another
feature owns, it asks for that feature and the smoke features. `feature-paths.ts` builds each
feature's `paths` from these lists:

- `corePaths`, the globs that every journey on `local` runs: the `local` app in `packages/testing`,
  the API contract, the client, the CLI that `bun verify up` logs in with and runs `impz events`
  with, and the parts of impd that create, list, sleep and destroy an imp. It also holds each file
  that impd reads but that you can't trace to a journey. Comment each entry with why it is there, so
  the next person to edit it can tell whether to move it to a feature. Only the smoke features hold
  it.
- a feature's own globs, its folders and its files inside shared code, such as the image routes in
  `packages/daemon` for `mcp-reads`. The smoke features hold the own globs of every other feature
  too, so that you learn the app still starts after each change to one feature's files.
- the verify tool's own code, `scripts/verify/**`, which only the first smoke feature,
  `api-lifecycle`, holds, because its journey runs the CLI end to end. Keep a harness that shapes
  the app under test, such as `packages/testing`, in `corePaths`.

`packages/mcp` is in no core list, because the CLI and impd import it at start but only an MCP
journey calls it. Name it in each feature whose journey calls an MCP tool.

A journey reaches a path when its actions, its reads or the CLI commands it runs run that path, and
so does each step that `bun verify up` runs before any journey, such as `impz login`. impd loads
every route and the MCP server at start, and `bun verify doctor` runs before every journey, but
neither puts a path in a feature. A change that breaks the start still fails each journey that the
change flags.

## Features on a real VM

A feature that runs on `local-kvm` holds the `vm` list in `feature-paths.ts` and the impd folders of
its own journey, such as `packages/daemon/src/imps/exec/` for an exec. It never holds `corePaths`.
The `vm` list holds what a stand-in VM never runs, such as the guest agent, the kernel and the image
a journey boots. Its journey runs the rest of impd too, but a change to the rest of impd gets its
verdict from the smoke features on `local`, which start in seconds where a real VM takes over a
minute.

## Add a path

1. Put each path in the list for the journeys that reach it:
   - Add a path that one journey or a few reach to the own globs of those features.
   - Add a path that every journey on `local` reaches to `corePaths`, with a comment on why.
   - Add a file that impd reads, but that you can't trace to a journey, to `corePaths`. An extra
     journey run costs less than a missed feature.
   - Add a path that only a real VM runs to the `vm` list.
   - Add a file that the running app never reads, such as a test or a test helper, to
     `ignoredPaths`. `bun verify gate` never asks for a verdict on a change to an ignored file, even
     when a feature's glob matches it too.
   - Add a verify helper that `bun verify up` runs to the verify tool's globs, which the first smoke
     feature holds.
   - Add a new package folder to one of these lists, by a glob that spells out its name, such as
     `packages/{fir,spruce}/**`, and its `package.json` to the manifests in `ignoredPaths`. The test
     in step 3 fails until a glob names the folder, and the test that maps every tracked file fails
     until the manifest is in `ignoredPaths`.
2. For each glob you add to `corePaths` or to a feature, check that an entry in
   [`skill-gate.json`](../../../../.claude/skill-gate.json) matches it, such as
   `{ "match": "packages/cli/**", "skills": ["verify"] }`. With the entry, the skill-gate hook
   blocks an edit to a matching file until the agent loads this skill. The hook is a separate check
   from `bun verify gate`. For a glob you remove, delete an entry that only it used.
3. Run `bun run test scripts/verify/feature-paths.test.ts`. The test fails when:
   - a tracked file that a feature holds matches no `verify` entry in `skill-gate.json`;
   - a sample file flags other features than the test expects;
   - a tracked file matches no feature or ignore glob;
   - a package folder under `packages/` has no file that any list matches.

   Fix the glob or the entry named in the failure, and run the test again. When you move a path on
   purpose, change the features that the test expects for its sample file.

4. Run `bun verify lint`, and fix each failure it reports.

Put the features and the globs in any order. A changed file that no ignore glob matches counts for
every feature whose glob matches it. The order of the features sets only the row order of
`bun verify features` and the report.

After you add a feature, write its file under `references/`, and run the steps in
[Edit the skill and the registry](../SKILL.md#edit-the-skill-and-the-registry).
