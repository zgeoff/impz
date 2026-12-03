# Releasing

When you look after impz's releases and a step falls outside what the workflows do, find the section
for your case, such as a release that fails to tag or a breaking change, and follow its steps.

Releases come from `main` through [release-please](https://github.com/googleapis/release-please) and
two workflows. `main.yml` runs on every merge to `main`, and after every test job of that run passed
or was skipped, its `release` job opens or updates the release PR, which bumps every version, the
changelog and the lock file. The job calls the shared release-please workflow of `zgeoff/tools` at
the commit that repo-sync pins. It merges the release PR once every check on the PR passes, and a
draft release PR or one labelled `autorelease: hold` stays open. The run that merges the release PR
tags `vX.Y.Z`. That merge commit is a later commit than the one the run tested, so its own run, the
one that its push starts, tests the tagged tree.

In that run, the `publish` job attaches the CLI binaries that the run's `release-build` job built,
with their `SHA256SUMS` and an attestation, after it checks their SHA-256, and publishes
`@impz/client` to npm when npm lacks that version. A version older than the one that `latest` names
goes out under `previous`. The `cli-smoke` job ran each binary on its own platform first, and
neither release job builds anything. The `publish` job attaches to the newest release only when that
release tags the commit under test, so the run that merged the release PR attaches nothing, and a
rerun of the merge commit's run attaches what an earlier attempt left out. It leaves a release alone
once it holds `SHA256SUMS`. When a newer push replaced the merge commit's run, which
[the main run](./development.md#ci) allows, the release keeps no CLI build: run the release workflow
for its tag.

The release workflow, `release.yml`, no longer starts by itself. Run it by hand for a tag, as
[Republish](#republish) says, to build the guest kernel, the system drive, the host image, the base
image, `@impz/testing`, `@impz/pulumi` and the Homebrew formula, smoke-test each, and publish and
attest them. Its `publish` and `npm-publish` jobs run in the `release` environment, which admits
`main` alone. It never publishes `@impz/client`. Before it attaches anything, it fails when a CLI
binary that it rebuilt differs from the one the release holds, so it never replaces the build that
the main run tested and attested. Every artifact carries the tag's version without the `v`, so a
client, an impd and a NixOS flake pinned to one tag agree. The workflows' own comments cover each
job; this runbook holds the steps they do not do.

## What a release publishes for each architecture

The release has two sets of guest assets. The x86_64 kernel `vmlinux` and system drive
`imp-system.squashfs` keep their names and bytes. The `assets-arm64` job builds the arm64 kernel
`Image-arm64` and system drive `imp-system-arm64.squashfs` on an `ubuntu-24.04-arm` runner, and the
`assets` job adds both to `dist/` and to `SHA256SUMS`, which the release attests. A tag from before
the arm64 guest has no `kernel/config-base-arm64`, so a republish of it builds the assets it always
had.

`imp-base:X.Y.Z` is one index of two images. The `base` job builds and checks each architecture's
image on a runner of that architecture, and pushes it under the staging tag `X.Y.Z-x86_64` or
`X.Y.Z-arm64`, which only the release reads. The `base-index` job joins the two checked digests into
the index under `X.Y.Z`, and attests the index. Before the tag moves, `base-index` has
`docker buildx imagetools create --dry-run` print the index it would make, and fails unless that
index holds those two digests, each for its own linux platform, and nothing else. It checks the
registry's index again after the join. Each leg takes the digest from its own `docker push`, so a
staging tag that changes afterwards names nothing the release attests. A tag from before the arm64
guest has no arm64 base image: its arm64 leg skips, its x86_64 leg checks the image with the
arguments that tag's `check-base-image.sh` takes, and `base-index` publishes that one image under
`X.Y.Z`. Once a release has published an index, pin the base image to the index digest that
`docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:X.Y.Z` prints, and check that digest with
`gh attestation verify`. `DEFAULT_BUILD_IMAGE` in `default-build-image.ts` stays on the last
single-architecture image until the first release publishes an index, and a follow-up pull request
repins it. Until then, an arm64 host refuses its builder image, with a message that names both
architectures. Delete old staging tags, like the `dryrun-` tags, in the package settings.

## The Pulumi plugin

Every release from the one that added `packages/pulumi` attaches four plugin tarballs, named
`pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz`, for linux and darwin on amd64 and arm64. The
`assets` job builds them with `scripts/release/build-pulumi-plugin.sh`, which compiles the plugin
with `bun build --compile`, and checks them with `scripts/release/check-pulumi-plugin.sh`. That
check fails the release unless each tarball holds the executable alone at its root, and the one for
the runner's own os and arch starts. They are in `SHA256SUMS` and the assets' attestation. Pulumi
finds them through the `pluginDownloadURL` in the SDK, `github://api.github.com/zgeoff/impz`, which
reads the release tagged `v<version>`, so the plugin of an impd release needs no publish of its own.
The `release-build` job in `main.yml` builds and checks the tarballs on each main run, and packs
`@impz/pulumi` the way the release does, without publishing. The release publishes `@impz/pulumi` to
npm too, behind `NPM_PULUMI_PUBLISH_ENABLED`;
[Set up a repository for releases](#set-up-a-repository-for-releases) has the steps.

## Release changes that open no release PR

A `refactor:`, `docs:`, `test:` or `chore:` commit opens no release PR, so it reaches no host until
a later `feat:` or `fix:` lands. To release such commits sooner, merge a commit whose message ends
with the footer `Release-As: <version>`, such as `Release-As: 4.2.1`. release-please then opens the
release PR for that version.

## A release that fails to tag

The release App's token has no Workflows permission, so GitHub refuses it a tag on a merge commit
that a change to `.github/workflows/` has left behind the head of `main`. The `release` job tags in
the same run that merges, seconds after the merge. When a workflow change lands first, the job fails
before release-please runs, with an error that names the release PR and the changed files, and it
fails on every later run until you recover:

1. On the merged release PR, replace the label `autorelease: pending` with `autorelease: tagged`.
   release-please then skips that version.
2. Merge a commit with the footer `Release-As: <next patch version>`.
3. Merge no pull request that changes `.github/workflows/` until the new release PR has merged and
   its `release` job has tagged it.

## Breaking changes

A client accepts any impd of its own major version, so a change that breaks the protocol between
them must ship as a new major. release-please bumps the major only for a commit marked as breaking,
and the breaking-change workflow fails a pull request that changes the protocol and has no `!` in
its title.

The protocol lives in `packages/api/protocol-schema.json`: every oRPC procedure's input and output,
the messages of the `/exec` and `/tunnel` streams and of the `/images/build-context` upload, the
error codes with their data, and the wire constants, each as JSON Schema that zod derives from the
contract. `bun run render:protocol` writes the file, and `bun test` fails until it matches the code.
The CLI's `--json` output that other programs read has its own schema, one JSON Schema per command,
in `packages/cli/json-output-schema.json`, which the same command writes.
[JSON output](../guides/cli.md#json-output) covers what a reader can rely on.

The check is the shared `breaking-change.yml` of `zgeoff/tools`, which runs `cat` over both schema
files. The workflow prints them at the pull request's head and at its base commit, and fails when
the two differ and the PR title has no `!` before its colon. It does not tell a change that breaks a
client from one that only adds a field, so any change to either schema needs the mark in the title,
even a change that only adds an optional field.

To mark a change, put a `!` after the type, as in `feat(#412)!: drop imps.get`, or add a
`BREAKING CHANGE: <what breaks>` footer to a commit message. The repository squash-merges, and the
check reads the PR title, so put the `!` in the PR title. A `BEGIN_COMMIT_OVERRIDE` block in the PR
body replaces the message release-please reads. Editing the title runs the check again.

## Set up a repository for releases

`zgeoff/impz` has had these steps done. Follow them for a new repository, or to set one up again.

1. **The release App.** Events from `GITHUB_TOKEN` start no workflows, so a release PR opened with
   it would get no CI run, and the `release` job is skipped until an App is configured. Create a
   GitHub App, or reuse `zgeoff-release`, with no webhook and with Contents and Pull requests read
   and write. Install it on the repository and on `zgeoff/homebrew-tap`. Add the Actions variable
   `RELEASE_APP_ID` (the App's client ID) and the Actions secret `RELEASE_APP_PRIVATE_KEY`, and turn
   on Settings → General → "Allow auto-merge".
2. **GHCR.** The first push creates the `imp-host` and `imp-base` packages as private. Make each one
   public in its package settings, so a server pulls it without a login, and link `imp-base` to the
   repository.
3. **The Homebrew tap.** Add the Actions variable `HOMEBREW_TAP` = `homebrew-tap`: the repository
   name, not the full slug. Without it, or without the App, the release workflow skips its `tap` job
   and still runs its other jobs.
4. **npm.** Trusted publishing can only be set up for a package that exists, so publish a new
   package the first time by hand, from a machine logged in with `npm login`:

   ```sh
   tarball=$(scripts/release/pack-client.sh)
   scripts/release/check-client-package.sh "$tarball"
   npm publish "$tarball" --access public
   ```

   Then add the trusted publisher on npmjs.com (workflow `main.yml`, environment `release`). From
   then on the `publish` job of `main.yml` publishes each release with OIDC, and no npm token lives
   in CI. It publishes whenever npm lacks the version, so the `NPM_PUBLISH_ENABLED` variable that an
   earlier workflow read does nothing and can be deleted.

   Take the same steps for `@impz/testing`, with its own variable and the workflow `release.yml`.
   Its check installs the client tarball of the same release beside it:

   ```sh
   client=$(scripts/release/pack-client.sh)
   tarball=$(scripts/release/pack-testing.sh)
   scripts/release/check-testing-package.sh "$tarball" "$client"
   npm publish "$tarball" --access public
   ```

   Then add its trusted publisher on npmjs.com (workflow `release.yml`, environment `release`), and
   set the Actions variable `NPM_TESTING_PUBLISH_ENABLED` to `true`.

   `@impz/pulumi` takes the same steps, with three differences. Its check installs the tarball into
   an empty Bun project and imports the SDK, and needs no client tarball. Publish a placeholder
   version by hand, never one that a release will ship: the release skips a version that npm has
   already, so a hand-published release version would stay without provenance. In a throwaway
   worktree, set `version` in `packages/pulumi/package.json` to `0.0.1`, then run:

   ```sh
   tarball=$(scripts/release/pack-pulumi.sh)
   scripts/release/check-pulumi-package.sh "$tarball"
   npm publish "$tarball" --access public
   ```

   Then add its trusted publisher on npmjs.com (workflow `release.yml`, environment `release`) with
   permission to publish directly: a trusted publisher made without `--allow-publish` allows only
   `npm stage publish`, and the release's `npm publish` fails with `ENEEDAUTH`. An unused trusted
   publisher expires after 2 days, so add it only when the first release that publishes the package
   is less than 2 days away. Set the Actions variable `NPM_PULUMI_PUBLISH_ENABLED` to `true` at the
   same time. After that release publishes, check the provenance badge on the package's npm page.

## Dry run

To build and check everything for the current `main` as a release would, without publishing a
release, run the release workflow with no tag:

```sh
gh workflow run release.yml
```

It pushes `imp-host:dryrun-<sha>` and `imp-base:dryrun-<sha>`, attests them and the assets, and
leaves the assets as the `release-assets` workflow artifact. Delete old `dryrun-` tags in the
package settings. To build without a push:

```sh
scripts/release/build-release-assets.sh                                   # dist/ and dist/SHA256SUMS
IMP_VERSION=$(jq -r .version package.json) scripts/release/build-release.sh
scripts/release/check-release-image.sh "imp-host:$(jq -r .version package.json)" "$(jq -r .version package.json)" dist/SHA256SUMS
```

To check the Homebrew formula by hand:

```sh
scripts/release/build-formula.sh 1.2.3 dist/SHA256SUMS > /tmp/impz.rb && ruby -c /tmp/impz.rb
brew install --formula /tmp/impz.rb && brew test impz    # on a machine with brew
```

## Republish

When a release was tagged but its build or publish failed, fix the cause on `main` if it is in the
workflow or in its step scripts, then run the release workflow for the tag:

```sh
gh workflow run release.yml -f tag=vX.Y.Z
```

It builds the tag's sources, not `main`'s, with `main`'s step scripts, and replaces the release
assets other than the CLI binaries, which it checks against its own build, and the `imp-host:X.Y.Z`
tag. It publishes `imp-base:X.Y.Z` and the npm packages only where they are missing, and moves
`latest` only when the tag is the newest release. A fix to the sources needs a new release, not a
republish.

## An unattested imp-base

A published `imp-base` tag never moves, because consumers pin it by digest. So when `imp-base:X.Y.Z`
exists before the release pushes it, and carries no attestation from this repository, the `base` and
`base-index` jobs fail with an error that names the tag and its digest. This workflow did not vouch
for that image: someone with a leaked `write:packages` token could have pushed it ahead of the
release. Treat it as a possible compromise and investigate:

```sh
docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:X.Y.Z
gh attestation verify oci://ghcr.io/zgeoff/imp-base:X.Y.Z -R zgeoff/impz
```

The workflow never deletes, re-pushes or attests such a tag. Consumers that pinned an earlier digest
are not affected, and the next release publishes its own tag. Leave deleting the package version to
the owner. The same holds when a run pushes the image and then fails at its own attest step. When
the verify failed only for a transient reason, such as an API error, republish.
