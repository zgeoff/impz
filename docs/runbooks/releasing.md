# Releasing

Ship impz from `main` through release-please. Merge the release PR when its checks pass and it
contains the changes you want to ship. Check the workflow run for the tagged commit to see what
published. Follow the recovery steps if tagging or publishing fails.

## Ship a release

1. After a releasable change, such as a `feat:` or `fix:` commit, passes CI on `main`, find the
   release PR. If you have changes to ship and no release PR, merge a commit with a
   `Release-As: <version>` footer. Expect a release PR proposing that version.
2. Check the proposed version and changelog, then merge the release PR. Hold other pushes to `main`
   until the merge commit's run finishes. Another push can replace a waiting run, and a workflow
   change can prevent the release App from tagging the merge commit. During the merge commit's run
   or a later run, expect release-please to tag the merge commit `v<version>`. Only the tagged
   commit's run can publish artifacts.
3. Check the tagged commit's run and the GitHub release. Expect `SHA256SUMS` and its listed files,
   the version tags for `imp-host` and `imp-base`, and the enabled npm packages at the same version.
   For the latest stable release, check `imp-host:latest` and the Homebrew formula if the tap is
   configured.

## Breaking changes

1. After changing the wire protocol or a supported CLI JSON response, run `bun run render:protocol`.
   Expect updated schemas in `packages/api/protocol-schema.json` and
   `packages/cli/json-output-schema.json`. From 1.0 onward, the client accepts an impd of the same
   major version. Before 1.0, the minor version must match too.
2. Review both schema diffs. Treat removed or renamed fields, type changes, dropped commands, and
   required fields becoming optional as breaks for programs that read the CLI's JSON. Check
   additions too, such as a required API input or a new enum value in CLI output. The line check can
   pass additions that break callers.
3. Put `!` before the colon in a breaking PR's title, as in
   `feat!: remove the legacy status field`. Expect the check to accept the marked change and
   release-please to propose a breaking version after squash merge. If you use a
   `BEGIN_COMMIT_OVERRIDE` block, mark the commit in that block as breaking too.

When you write a program that reads `impz --json`, rely on the fields and commands in
`packages/cli/json-output-schema.json`. Within a major version, keep the documented names, types and
required fields. Skip unknown fields because impd can return fields outside the schema. Treat other
JSON modes, including `impz ls --all --json`, as free to change.

## Ship a release candidate

1. In `release-please-config.json`, set `versioning` to `prerelease`, `prerelease` to `true`, and
   `prerelease-type` to `rc` under `packages["."]`. Merge the change. Expect release-please to
   propose a candidate of the pending version, such as `9.0.0-rc`.
2. Follow [Ship a release](#ship-a-release). Expect a GitHub prerelease and versioned images. Run
   `npm view @impz/client dist-tags` and repeat for the other enabled packages. Expect the candidate
   under `next` and the stable version under `latest`. Expect the host image's `latest` tag and the
   Homebrew formula to stay on the stable release.
3. To ship the final version, remove the prerelease settings and merge the change with a
   `Release-As:` footer naming the final version. Expect a release PR for that version. Follow
   [Ship a release](#ship-a-release) to merge the PR and verify the release.

## A release that fails to tag

If the release App cannot tag the release PR's merge commit, check the job log and the intervening
commits. Follow these steps if a workflow change landed after the release PR merged.

1. On the merged release PR, replace `autorelease: pending` with `autorelease: tagged`.
   Expect release-please to skip the abandoned version.
2. Merge a commit with `Release-As: <next version>` in its message footer. Expect a new release PR.
   Use the next patch version for a stable release.
3. Merge the new release PR and hold other pushes until its main run finishes. Expect a tag at the
   new merge commit and the artifacts listed in [Ship a release](#ship-a-release).

## A release whose jobs failed

1. Find the run on `main` for the tagged commit. If a later push replaced the waiting run, ship the
   next release. Only the tagged commit's run can publish the missing artifacts.
2. If the tagged commit's run failed for a transient reason, rerun its failed jobs.
   The asset upload can resume when the uploaded files match the build. The image and npm jobs keep
   existing version tags and package versions.
3. If the workflow, sources or published files need a correction, merge the fix and ship a new
   version. If you still have no release PR, use a `Release-As:` footer.
4. If you rerun an older candidate, check each enabled package's `next` tag afterward. If publishing
   a missing version moved the tag backward, restore it with
   `npm dist-tag add @impz/client@<newest-candidate> next`. Repeat for each affected package.

## What a release publishes for each architecture

1. Check the release's `SHA256SUMS` for the guest kernel and system drive for both x86_64 and arm64.
   For the files the kernel procedure uses, see [Guest kernel](./kernel.md).
2. When you update the default builder image, run
   `docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:<version>`. Expect one index with Linux
   amd64 and arm64 images.
3. Verify the index by digest with
   `gh attestation verify oci://ghcr.io/zgeoff/imp-base@<digest> -R zgeoff/impz`. If verification
   succeeds, pin the default builder image to that index digest under
   `packages/daemon/src/imps/docker-contract/` so both architectures use the same digest.

## A version tag with an unexpected image digest

1. If the image job reports a digest mismatch, compare the digest in its log with the image at the
   version tag. Run `docker buildx imagetools inspect ghcr.io/zgeoff/imp-base:<version>`, or
   substitute `imp-host` for the host image. The release job keeps an existing version tag.
2. Run `gh attestation verify oci://ghcr.io/zgeoff/imp-base@<digest> -R zgeoff/impz` on the digest
   you found. Use the corresponding repository for `imp-host`. If verification fails or the digest
   differs from the build, investigate before using the image. Leave package version deletion to the
   repository owner.

## Check Pulumi delivery

1. If you changed the provider schema, run `bun --cwd packages/pulumi run gen` with the Pulumi CLI
   installed. Expect an updated schema and SDK. See the
   [provider README](../../packages/pulumi/README.md) for operator setup and resource usage.
2. From the tagged release, check for `pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz` for Linux
   and macOS on amd64 and arm64. Expect all four archives in `SHA256SUMS` and one compiled
   executable at the root of each archive.
3. With a fresh `PULUMI_HOME`, run
   `pulumi plugin install resource impz <version> --server github://api.github.com/zgeoff/impz`.
   Expect Pulumi to install the executable for your platform from the GitHub release tagged
   `v<version>`. The SDK uses that same server and version to locate the plugin. The executable
   bundles Bun.
4. If npm publishing is enabled for the SDK, check the same version on npm. Expect JavaScript and
   declarations in the package, and the plugin on GitHub.

## Set up a repository for releases

1. Install a GitHub App with Contents and Pull requests write access on the release repository. Set
   `RELEASE_APP_ID` to the App's client ID and add `RELEASE_APP_PRIVATE_KEY` as a secret in the
   `release` environment. Restrict that environment to `main`. Expect a successful main run with
   releasable changes to open a release PR.
2. After the first push creates the GHCR packages, make `imp-host` and `imp-base` public. Link
   `imp-base` to the repository. Expect anonymous pulls to work.
3. To update Homebrew on release, install the App on `zgeoff/homebrew-tap` too. Set `HOMEBREW_TAP`
   to `homebrew-tap`. Expect the tap job to update the formula when GitHub marks a stable release as
   latest.

### Enable npm publishing

1. For a package you have yet to publish, use a disposable checkout with dependencies installed.
   Pick a placeholder version outside the release sequence because publishing is permanent for that
   version and CI skips versions that exist on npm.
2. Set the version in the package manifest. For Pulumi, set the same version in
   `packages/pulumi/sdk/package.json` in both `version` and `pulumi.version`. From the repository
   root, use the commands for your package to pack and check it.

   ```sh
   tarball=$(scripts/release/pack-client.sh)
   scripts/release/check-client-package.sh "$tarball"
   ```

   ```sh
   client=$(scripts/release/pack-client.sh)
   tarball=$(scripts/release/pack-testing.sh)
   scripts/release/check-testing-package.sh "$tarball" "$client"
   ```

   For testing, set the client manifest to the same version before packing.

   ```sh
   tarball=$(scripts/release/pack-pulumi.sh)
   scripts/release/check-pulumi-package.sh "$tarball"
   ```

3. Once the checks pass, publish the placeholder with `npm publish "$tarball" --access public` from
   a machine signed in to npm. Expect the package to appear on npm.
4. Set up a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for the release
   repository, workflow `main.yml`, and environment `release`. Allow direct publishing. Add the
   publisher no more than two days before the first CI publish because the publisher expires unless
   that publish succeeds within two days.
5. Set `NPM_TESTING_PUBLISH_ENABLED` or `NPM_PULUMI_PUBLISH_ENABLED` to `true` for the package you
   enabled. CI includes the client by default. After the next release, check the new version and its
   provenance on npm.

## Build a release by hand

1. From the repository root, build the Linux amd64 host image with Docker Buildx. Expect a local
   `imp-host` image tagged with the package version.

   ```sh
   version=$(jq -r .version package.json)
   IMP_VERSION="$version" scripts/release/build-release.sh
   ```

2. To check against CI, put the checksum file from the `release-assets-<sha>` artifact for the
   commit you built in `dist/`. Run
   `scripts/release/check-release-image.sh "imp-host:$version" "$version" dist/SHA256SUMS` to check
   whether the binary versions and guest files match.
3. On a machine with Homebrew, use the checksum file from a published stable release to render,
   install and test the formula. Set `version` to that release's version without the leading `v`.
   Expect the installed CLI to report that version.

   ```sh
   scripts/release/build-formula.sh "$version" dist/SHA256SUMS > /tmp/impz.rb &&
     ruby -c /tmp/impz.rb &&
     brew install --formula /tmp/impz.rb &&
     brew test impz
   ```
