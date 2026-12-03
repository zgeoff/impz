import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImpdError } from '../../../platform/errors/impd-error';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import type { planRootfs } from './plan-rootfs';
import { readMkfsEnv } from './read-mkfs-env';
import type { LinkFix } from './types';

// mke2fs -d takes owners, modes and extended attributes from the tar's headers, so impd needs no
// privilege to set them, and the default features keep resize_inode, which an online grow needs.
// A hard link's header lands on the file it shares, so the target's owner and mode go back after.
export async function writeExt4Image(
  tarPath: string,
  image: string,
  plan: ReturnType<typeof planRootfs>,
  linkFixes: readonly LinkFix[] = [],
): Promise<void> {
  await runChecked(['truncate', '-s', String(plan.bytes), image]);

  await runChecked(
    [
      'mkfs.ext4',
      '-q',
      '-F',
      '-L',
      'imp-root',
      ...(plan.inodes === null ? [] : ['-N', String(plan.inodes)]),
      '-d',
      tarPath,
      image,
    ],
    { env: readMkfsEnv() },
  );

  await writeLinkFixes(image, linkFixes);
}

async function writeLinkFixes(image: string, fixes: readonly LinkFix[]): Promise<void> {
  if (fixes.length === 0) {
    return;
  }

  const commands = join(dirname(image), 'link-fixes');

  writeFileSync(
    commands,
    Buffer.from(fixes.flatMap((fix) => formatLinkFix(fix)).join(''), 'latin1'),
    { mode: 0o600 },
  );

  try {
    const result = await runCommand(['debugfs', '-w', '-f', commands, image]);

    // debugfs exits 0 when a command fails, and its banner is on stderr too
    const failures = result.stderr
      .split('\n')
      .filter((line) => line.trim() !== '' && !/^debugfs \d/v.test(line));

    if (result.exitCode !== 0 || failures.length > 0) {
      throw new Error(`debugfs could not restore a hard link's owner: ${failures.join('; ')}`);
    }
  } finally {
    rmSync(commands, { force: true });
  }
}

// debugfs reads one command a line, and a name in double quotes, with `""` for a quote.
function formatLinkFix(fix: Readonly<LinkFix>): string[] {
  if (fix.path.includes('\n')) {
    throw new ImpdError('BAD_REQUEST', {
      message: 'the image has a hard link with a newline in its name, which impd cannot restore',
    });
  }

  const path = `"/${fix.path.replaceAll('"', '""')}"`;

  return [
    `sif ${path} mode 0${fix.mode.toString(8)}\n`,
    `sif ${path} uid ${String(fix.uid)}\n`,
    `sif ${path} gid ${String(fix.gid)}\n`,
  ];
}
