interface ReleaseAttachment {
  // the release tags the commit under test
  readonly isTagged: boolean;

  // the names to upload, in order: every file the release lacks, then SHA256SUMS when it lacks
  // that, so SHA256SUMS is on the release only once every file it lists is
  readonly uploads: readonly string[];
}

// Attaches the build to a release that tags the commit under test, and only the names that the
// release lacks, so it never replaces what a person or an earlier run attached. A release that tags
// another commit gets nothing.
export function pickReleaseAttachment(
  taggedSHA: string,
  sha: string,
  fileNames: readonly string[],
  assetNames: readonly string[],
): ReleaseAttachment {
  if (taggedSHA !== sha) {
    return { isTagged: false, uploads: [] };
  }

  const lacking = fileNames.filter((name) => !assetNames.includes(name));

  return {
    isTagged: true,
    uploads: [
      ...lacking.filter((name) => name !== 'SHA256SUMS'),
      ...lacking.filter((name) => name === 'SHA256SUMS'),
    ],
  };
}
