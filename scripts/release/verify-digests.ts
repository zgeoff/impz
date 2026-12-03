import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The files that a digest file lists, each checked against its SHA-256. The publish job holds the
// OIDC token and installs nothing, so this file imports only Node's own modules.
export function verifyDigests(directory: string, digestFile: string): string[] {
  const lines = readFileSync(join(directory, digestFile), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');

  if (lines.length === 0) {
    throw new Error(`${digestFile} lists no file`);
  }

  return lines.map((line) => {
    const [digest, name] = line.split(/\s+\*?/u);

    if (digest === undefined || name === undefined || name === '') {
      throw new Error(`${digestFile} has a line that is not "<sha256> <file>": ${line}`);
    }

    const actual = createHash('sha256')
      .update(readFileSync(join(directory, name)))
      .digest('hex');

    if (actual !== digest) {
      throw new Error(`${name} has the SHA-256 ${actual}, and ${digestFile} lists ${digest}`);
    }

    return name;
  });
}
