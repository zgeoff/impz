import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { MoveHeaderRefusedError } from './move-header-refused-error';

// Puts the system drive that arrived in a set at this host's own path for its SHA-256, which other
// snapshots trust, so the bytes must hash to the SHA-256 that the ticket approved. A drive there
// already stays, and a refused or cut install leaves nothing at the path.
export async function installSetDrive(from: string, to: string, sha256: string): Promise<void> {
  if (existsSync(to)) {
    return;
  }

  const found = await readFileSha256(from);

  if (found !== sha256) {
    throw new MoveHeaderRefusedError('BAD_REQUEST', 'the system drive does not match its sha256');
  }

  mkdirSync(dirname(to), { recursive: true });

  const temp = `${to}.${crypto.randomUUID()}.part`;

  try {
    copyFileSync(from, temp, constants.COPYFILE_FICLONE);
    renameSync(temp, to);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Reads the file's SHA-256 without holding more than a chunk of it
async function readFileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');

  for await (const chunk of Bun.file(path).stream()) {
    hash.update(chunk);
  }

  return hash.digest('hex');
}
