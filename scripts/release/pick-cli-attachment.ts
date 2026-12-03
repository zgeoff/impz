import { isCLIBinaryName } from './is-cli-binary-name.ts';

interface CLIAttachment {
  // the release tags the commit under test
  readonly isTagged: boolean;

  // the release lacks the CLI build's SHA256SUMS, which goes up after the binaries
  readonly shouldUpload: boolean;

  // the release holds CLI binaries but no SHA256SUMS, and this run cannot finish the upload
  // because the release tags another commit
  readonly isStranded: boolean;
}

// Attaches the CLI build only to a release that tags the commit under test, and only while the
// release lacks SHA256SUMS, which the release workflow's own sums never replace. A run of another
// commit cannot finish a failed upload, so it reports that release as stranded.
export function pickCLIAttachment(
  taggedSHA: string,
  sha: string,
  assetNames: readonly string[],
): CLIAttachment {
  const hasSums = assetNames.includes('SHA256SUMS');

  if (taggedSHA !== sha) {
    return {
      isTagged: false,
      shouldUpload: false,
      isStranded: !hasSums && assetNames.some((name) => isCLIBinaryName(name)),
    };
  }

  return { isTagged: true, shouldUpload: !hasSums, isStranded: false };
}
