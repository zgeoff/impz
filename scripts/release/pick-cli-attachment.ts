interface CLIAttachment {
  // the release tags the commit under test
  readonly isTagged: boolean;

  // the release lacks the CLI build's SHA256SUMS, which goes up after the binaries
  readonly shouldUpload: boolean;
}

// What a run does with the release that a tag names: attaches the CLI build only to a release that
// tags the commit under test, and only while the release lacks SHA256SUMS. The release workflow's
// own SHA256SUMS, which also lists the kernels, is never replaced.
export function pickCLIAttachment(
  taggedSHA: string,
  sha: string,
  assetNames: readonly string[],
): CLIAttachment {
  if (taggedSHA !== sha) {
    return { isTagged: false, shouldUpload: false };
  }

  return { isTagged: true, shouldUpload: !assetNames.includes('SHA256SUMS') };
}
