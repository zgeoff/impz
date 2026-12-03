// One line per file, in the order given: the hex digest, then the file name.
export function parseSha256sumOutput(output: string, fileCount: number): string[] {
  const digests = output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => /^[0-9a-f]{64}(?= )/u.exec(line)?.[0]);

  const found = digests.filter((digest) => digest !== undefined);

  if (found.length !== digests.length || found.length !== fileCount) {
    throw new Error(
      `sha256sum printed ${String(digests.length)} lines for ${String(fileCount)} files`,
    );
  }

  return found;
}
