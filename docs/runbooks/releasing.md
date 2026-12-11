# Releasing

When you look after impz's releases and a step falls outside what the workflows do, find the section
for your case, such as a release that fails to tag or a breaking change, and follow its steps.

Releases come from `main` through [release-please](https://github.com/googleapis/release-please) and
one workflow. `main.yml` runs on every merge to `main`, and after every test job of that run passed
or was skipped, its `release` job opens or updates the release PR, which bumps every version, the
changelog and the lock file. The job calls the shared release-please workflow of `zgeoff/tools` at
the commit that repo-sync pins. The job leaves the release PR open, and each later `feat:` or `fix:`
merge to `main` adds to it. Merge the release PR when the release is ready, so that one major
version holds every breaking change you mean to ship together. The first passed run of a push whose
commit is the merge commit, or contains it, tags the merge commit `vX.Y.Z`.

A release builds nothing. On every push, the run builds each artifact once and stores it under the
commit's SHA: the CLI and the Pulumi plugin tarballs (`release-build`), the x86_64 kernel and system
drive (`host-image`), the arm64 ones (`arm64-guest`), the host image (`release-image`), the base
image for each architecture (`base-image`, `base-index`) and the packed npm packages
(`release-build`). `release-assets` gathers the files into one `SHA256SUMS`, and the images are
pushed as `sha-<commit>`. Every artifact carries the version in `package.json`, so a client, an impd
and a NixOS flake pinned to one tag agree.

In the run of the tagged commit, the jobs after `release` ship what the run built. Only a run of the
tagged commit ships, so the run that merged the release PR into a commit that other merges followed
ships nothing.

- `attach` calls the shared `release-assets.yml` of `zgeoff/tools`. It finds the release whose
  `vX.Y.Z` tag points at the run's commit, checks `SHA256SUMS` against the SHA-256 that
  `release-assets` output, uploads each file the release lacks, then `SHA256SUMS`, and attests the
  files. It replaces no file and runs no install. A release gets all its files or the main run goes
  red, and the fix is to ship the next release.
  [Release assets](https://github.com/zgeoff/tools/blob/main/docs/architecture/release-assets.md)
  describes the job.
- `images` gives `imp-host` and `imp-base` the version tag, by the digest this run pushed, and moves
  `latest` of `imp-host` when the release is the newest. A version tag that exists is left as it is.
  `attest-images` attests both digests, and `tap` points the Homebrew formula at the new binaries
  when the release is the newest.
- `npm-publish` calls the shared `npm-publish.yml` of `zgeoff/tools`, which downloads the tarballs
  that `release-build` packed with no credential, checks each SHA-256, and runs
  `npm publish <tarball> --ignore-scripts` for each version that npm lacks and that the release tag
  at the run's commit names. It installs nothing and runs no package code while it holds the token.
  It publishes `@impz/client`, and `@impz/testing` and `@impz/pulumi` once their variables are set.
  It publishes a release candidate under `next` and any other version under `latest`. A rerun of an
  old run puts an older candidate under `next`, and a rerun of the newest run skips a version npm
  holds, so it never moves `next` back. Move it yourself with
  `npm dist-tag add @impz/client@<newest candidate> next`, and the same for each other package.

When a newer push replaced the run of the tagged commit, which [the main run](./development.md#ci)
allows, that commit has no build, so the release keeps no assets, its images stay untagged and npm
gets no packages: the `npm-publish` job of the newer run warns that the tag points at another
commit. Cut the next release, with a `Release-As:` footer when no `feat:` or `fix:` commit is
waiting. The workflows' own comments cover each job; this runbook holds the steps they do not do.

## What a release publishes for each architecture

The release has two sets of guest assets. The x86_64 kernel `vmlinux` and system drive
`imp-system.squashfs` are the files that every VM test of the run boots. The `arm64-guest` job
builds the arm64 kernel `Image-arm64` and system drive `imp-system-arm64.squashfs` on an
`ubuntu-24.04-arm` runner, and stores them once the two QEMU boots have passed. `release-assets`
adds both to `SHA256SUMS`, which the release attests.

`imp-base:X.Y.Z` is one index of two images. The `base-image` job builds and checks each
architecture's image on a runner of that architecture, and pushes it under the staging tag
`sha-<commit>-x86_64` or `sha-<commit>-arm64`, which only `base-index` reads. The `base-index` job
joins the two checked digests into the index `sha-<commit>`. Before the tag moves, `base-index` has
`docker buildx imagetools create --dry-run` print the index it would make, and fails unless that
index holds those two digests, each for its own linux platform, and nothing else. It checks the
registry's index again after the join. Each leg takes the digest from its own `docker push`, so a
staging tag that changes afterwards names nothing the release attests. The `images` job tags that
index `X.Y.Z`, and `attest-images` attests it. Once a release has published an index, pin the base
image to the index digest that `docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:X.Y.Z`
prints, and check that digest with `gh attestation verify`. `DEFAULT_BUILD_IMAGE` in
`default-build-image.ts` stays on the last single-architecture image until the first release
publishes an index, and a follow-up pull request repins it. Until then, an arm64 host refuses its
builder image, with a message that names both architectures. Delete old `sha-` tags in the package
settings once no release needs them.

## The Pulumi plugin

Every release from the one that added `packages/pulumi` attaches four plugin tarballs, named
`pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz`, for linux and darwin on amd64 and arm64. The
`release-build` job builds them on each main run with `scripts/release/build-pulumi-plugin.sh`,
which compiles the plugin with `bun build --compile`, and checks them with
`scripts/release/check-pulumi-plugin.sh`. That check fails the run unless each tarball holds the
executable alone at its root, and the one for the runner's own os and arch starts. They are in
`SHA256SUMS` and the assets' attestation. Pulumi finds them through the `pluginDownloadURL` in the
SDK, `github://api.github.com/zgeoff/impz`, which reads the release tagged `v<version>`, so the
plugin of an impd release needs no publish of its own. `release-build` also packs `@impz/pulumi`,
and the release publishes it to npm behind `NPM_PULUMI_PUBLISH_ENABLED`;
[Set up a repository for releases](#set-up-a-repository-for-releases) has the steps.

## Release changes that open no release PR

A `refactor:`, `docs:`, `test:` or `chore:` commit opens no release PR, so it reaches no host until
a later `feat:` or `fix:` lands. To release such commits sooner, merge a commit whose message ends
with the footer `Release-As: <version>`, such as `Release-As: 4.2.1`. release-please then opens the
release PR for that version.

## Prereleases

While `release-please-config.json` sets prerelease mode on the root component, the release PR
proposes a release candidate of the pending version, such as `9.0.0-rc` and then `9.0.0-rc.1`. Merge
it to ship that candidate: the run of the tagged commit ships it like any release, with every
package, binary, image and deploy script at the candidate's version, so its client and its impd
agree. A candidate moves no `latest`:

- npm gets each package the run publishes under the `next` dist-tag.
- `images` tags `imp-host` and `imp-base` with the candidate's version. It moves `imp-host:latest`,
  and `tap` updates the Homebrew formula, only for GitHub's latest release. GitHub marks the
  candidate as a prerelease and never makes a prerelease its latest release, so both stay on the
  last full release.
- The deploy scripts and the guides on `main` name the candidate's image until the full release.

After a candidate ships, check that `npm view @impz/client dist-tags` shows it under `next` and the
last full release under `latest`.

To turn prerelease mode on or off, or to ship the full release, follow
[Prereleases](https://github.com/zgeoff/tools/blob/main/docs/architecture/prereleases.md) in
zgeoff/tools.

## A release that fails to tag

The release App's token has no Workflows permission, so GitHub refuses it a tag on a merge commit
that a change to `.github/workflows/` has left behind the head of `main`. The `release` job tags the
merge commit after a run's tests pass, so minutes pass between the merge and the tag. After you
merge the release PR, merge no pull request that changes `.github/workflows/` until a run has tagged
it. When a workflow change lands first, the job fails with `Resource not accessible by integration`
or `404 Not Found`, and it fails on every later run until you recover:

1. On the merged release PR, replace the label `autorelease: pending` with `autorelease: tagged`.
   release-please then skips that version.
2. Merge a commit with the footer `Release-As: <next patch version>`.
3. Merge no pull request that changes `.github/workflows/` until the new release PR has merged and
   its `release` job has tagged it.

## Breaking changes

A client accepts any impd of its own major version, so a change that breaks the protocol between
them must ship as a new major. release-please bumps the major only for a commit marked as breaking.

The protocol lives in `packages/api/protocol-schema.json`: every oRPC procedure's input and output,
the messages of the `/exec` and `/tunnel` streams and of the `/images/build-context` upload, the
error codes with their data, and the wire constants, each as JSON Schema that zod derives from the
contract. `bun run render:protocol` writes the file, and `bun test` fails until it matches the code.
The CLI's `--json` output that other programs read has its own schema, one JSON Schema per command,
in `packages/cli/json-output-schema.json`, which the same command writes.
[JSON output](../guides/cli.md#json-output) covers what a reader can rely on.

The breaking-change check is the shared `breaking-change.yml` of `zgeoff/tools`. It compares both
schema files at the pull request's head with the ones at its merge base, and fails when the head
removes or changes a line, apart from a comma at the end of a line, and the PR title has no `!`
before its colon. The check passes a change that only adds lines. Some of those break a client, such
as a required input or a new enum value in a CLI output, so mark them.

To mark a change, put a `!` before the colon of the PR title, as in `feat(#412)!: drop imps.get`.
The repository squash-merges the title into the commit, and the check reads only the title, never a
`BREAKING CHANGE:` footer. A `BEGIN_COMMIT_OVERRIDE` block in the PR body replaces the message
release-please reads. Editing the title runs the check again.

## Set up a repository for releases

`zgeoff/impz` has had these steps done. Follow them for a new repository, or to set one up again.

1. **The release App.** Events from `GITHUB_TOKEN` start no workflows, so a release PR opened with
   it would get no CI run, and the `release` job is skipped until an App is configured. Create a
   GitHub App, or reuse `zgeoff-release`, with no webhook and with Contents and Pull requests read
   and write. Install it on the repository and on `zgeoff/homebrew-tap`. Add the Actions variable
   `RELEASE_APP_ID` (the App's client ID) and the `release` environment secret
   `RELEASE_APP_PRIVATE_KEY`, and turn on Settings → General → "Allow auto-merge".
2. **GHCR.** The first push creates the `imp-host` and `imp-base` packages as private. Make each one
   public in its package settings, so a server pulls it without a login, and link `imp-base` to the
   repository.
3. **The Homebrew tap.** Add the Actions variable `HOMEBREW_TAP` = `homebrew-tap`: the repository
   name, not the full slug. Without it, or without the App, `main.yml` skips its `tap` job and still
   runs its other jobs.
4. **npm.** Trusted publishing can only be set up for a package that exists, so publish a new
   package the first time by hand, from a machine logged in with `npm login`:

   ```sh
   tarball=$(scripts/release/pack-client.sh)
   scripts/release/check-client-package.sh "$tarball"
   npm publish "$tarball" --access public
   ```

   Then add the trusted publisher on npmjs.com (workflow `main.yml`, environment `release`). From
   then on the `npm-publish` job of `main.yml` publishes each release with OIDC, and no npm token
   lives in CI. It publishes a release's version whenever npm lacks it, so the `NPM_PUBLISH_ENABLED`
   variable that an earlier workflow read does nothing and can be deleted.

   Take the same steps for `@impz/testing`, with its own variable. Its check installs the client
   tarball of the same release beside it:

   ```sh
   client=$(scripts/release/pack-client.sh)
   tarball=$(scripts/release/pack-testing.sh)
   scripts/release/check-testing-package.sh "$tarball" "$client"
   npm publish "$tarball" --access public
   ```

   Then add its trusted publisher on npmjs.com (workflow `main.yml`, environment `release`), and set
   the Actions variable `NPM_TESTING_PUBLISH_ENABLED` to `true`.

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

   Then add its trusted publisher on npmjs.com (workflow `main.yml`, environment `release`) with
   permission to publish directly: a trusted publisher made without `--allow-publish` allows only
   `npm stage publish`, and the release's `npm publish` fails with `ENEEDAUTH`. An unused trusted
   publisher expires after 2 days, so add it only when the first release that publishes the package
   is less than 2 days away. Set the Actions variable `NPM_PULUMI_PUBLISH_ENABLED` to `true` at the
   same time. After that release publishes, check the provenance badge on the package's npm page.

## Build a release by hand

To check the release's pieces on your machine, without publishing anything:

```sh
IMP_VERSION=$(jq -r .version package.json) scripts/release/build-release.sh
```

`scripts/release/check-release-image.sh` then checks that image against the `SHA256SUMS` of a
`release-assets-<sha>` artifact of a main run. To check the Homebrew formula by hand:

```sh
scripts/release/build-formula.sh 1.2.3 dist/SHA256SUMS > /tmp/impz.rb && ruby -c /tmp/impz.rb
brew install --formula /tmp/impz.rb && brew test impz    # on a machine with brew
```

## A release whose jobs failed

The jobs after `release` are safe to run again: `images` leaves a version tag that exists, and
`npm-publish` skips a version npm holds. Release files are the exception: a release gets all its
files or the main run goes red, and the fix is to ship the next release. When you rerun more than
one run, rerun the newest last, because `npm-publish` puts what it publishes under `latest` or
`next`. A rerun runs the workflow and the step scripts of its own commit. When a job failed for a
cause outside the repo, such as an outage, rerun the failed `images`, `tap` or `npm-publish` job of
the run of the tagged commit. When the cause is in the workflow or a step script, push the fix to
`main`. `images`, `tap` and `npm-publish` act only in the run of the commit that the release tags,
so what they failed to publish stays missing until the next release, which ships with the fix. A fix
to the sources needs a new release.

## A version tag that names another image

A published `imp-base` tag never moves, because consumers pin it by digest, and neither does
`imp-host:X.Y.Z`. When the tag exists before the `images` job tags it, the job leaves it and says so
in its log, naming the digest the tag holds and the digest this run built. This run did not vouch
for that image. Someone with a leaked `write:packages` token could have pushed it ahead of the
release, so check what it holds:

```sh
docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:X.Y.Z
gh attestation verify oci://ghcr.io/zgeoff/imp-base:X.Y.Z -R zgeoff/impz
```

When it has no attestation from this repository, treat it as a possible compromise and investigate.
Nothing here deletes, re-pushes or attests such a tag. Consumers that pinned an earlier digest are
not affected, and the next release publishes its own tag. Leave deleting the package version to the
owner.
