import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../../../platform/process/run-command';
import type { CommandRunner } from '../../../platform/process/run-command';
import { readMkfsEnv } from './read-mkfs-env';

const PROBE_IMAGE_BYTES = 8 * 1024 ** 2;

const FIX =
  'imp needs an e2fsprogs 1.47.1 or later built with libarchive (the Debian package libarchive13t64 provides it); see docs/architecture/host.md#privileges';

// Writes a one-file tar into a small image, the way an image add does, and returns why mke2fs
// could not, or null when it could.
export async function readMke2fsTarFailure(
  run: CommandRunner = runCommand,
): Promise<string | null> {
  const directory = await mkdtemp(join(tmpdir(), 'impd-mke2fs-probe-'));

  try {
    await writeFile(join(directory, 'file'), 'probe\n');

    // a link target that is not ASCII, which fails to convert in the C locale
    await symlink('probé', join(directory, 'link'));

    const tar = join(directory, 'probe.tar');
    const image = join(directory, 'probe.ext4');

    const made = await run(['tar', '-cf', tar, '-C', directory, 'file', 'link']);

    if (made.exitCode !== 0) {
      return `tar could not write the probe tar: ${made.stderr.trim()}`;
    }

    const sized = await run(['truncate', '-s', String(PROBE_IMAGE_BYTES), image]);

    if (sized.exitCode !== 0) {
      return `truncate could not size the probe image: ${sized.stderr.trim()}`;
    }

    const written = await run(['mkfs.ext4', '-q', '-F', '-d', tar, image], { env: readMkfsEnv() });

    if (written.exitCode === 0) {
      return null;
    }

    return `mke2fs -d cannot read a tar: ${written.stderr.trim() || written.stdout.trim()}; ${FIX}`;
  } catch (error) {
    return `mke2fs -d could not run: ${error instanceof Error ? error.message : String(error)}; ${FIX}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
