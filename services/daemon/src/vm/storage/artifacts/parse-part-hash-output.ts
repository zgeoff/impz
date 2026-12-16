import type { PartHash } from './types';

// One line per file, in the order given: the size in bytes, a space, then the hex digest.
export function parsePartHashOutput(output: string, fileCount: number): PartHash[] {
  const lines = output.split('\n').filter((line) => line !== '');

  const hashes = lines.map((line) => {
    const match = /^(?<size>\d+) (?<sha256>[0-9a-f]{64})$/u.exec(line);

    return match?.groups === undefined
      ? undefined
      : { sizeBytes: Number(match.groups['size']), sha256: match.groups['sha256'] ?? '' };
  });

  const found = hashes.filter((hash) => hash !== undefined);

  if (found.length !== hashes.length || found.length !== fileCount) {
    throw new Error(
      `the hash child printed ${String(lines.length)} lines for ${String(fileCount)} files`,
    );
  }

  return found;
}
