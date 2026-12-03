import { isCLIBinaryName } from './is-cli-binary-name.ts';

// The CLI binaries that two SHA256SUMS files list with different digests, such as the sums that a
// main run attached and the sums that a rebuild of the same tag made.
export function collectChangedCLIDigests(attachedSums: string, rebuiltSums: string): string[] {
  const attached = parseCLIDigests(attachedSums);

  return [...parseCLIDigests(rebuiltSums)]
    .filter(([name, digest]) => {
      const before = attached.get(name);

      return before !== undefined && before !== digest;
    })
    .map(([name]) => name);
}

function parseCLIDigests(sums: string): Map<string, string> {
  const digests = new Map<string, string>();

  for (const line of sums.split('\n')) {
    const [digest, name] = line.split('  ');

    if (digest !== undefined && name !== undefined && isCLIBinaryName(name)) {
      digests.set(name, digest);
    }
  }

  return digests;
}
