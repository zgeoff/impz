import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runChecked } from '@impz/shared/commands/run-checked';
import type { CommandRunner } from '@impz/shared/commands/types';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { planRootfs } from './plan-rootfs';
import { readMkfsEnv } from './read-mkfs-env';
import type { AttributeFix, LinkFix, TarUsage } from './types';

type ImageFixes = Readonly<Pick<TarUsage, 'linkFixes' | 'attributeFixes'>>;

const NO_FIXES: ImageFixes = { linkFixes: [], attributeFixes: [] };

interface WriteExt4ImageOptions {
  readonly run: CommandRunner;
  readonly fixes?: ImageFixes;
}

// mke2fs -d takes owners and modes from the tar's headers, so impd needs no privilege to set them.
// Two things go in after: the owner and mode of a hard link's target, which the link's header
// overwrites, and the user attributes, because mke2fs reads only security.capability.
export async function writeExt4Image(
  tarPath: string,
  image: string,
  plan: ReturnType<typeof planRootfs>,
  options: Readonly<WriteExt4ImageOptions>,
): Promise<Refused | null> {
  const run = options.run;
  const fixes = options.fixes ?? NO_FIXES;

  await runChecked(['truncate', '-s', String(plan.bytes), image], {}, run);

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
    run,
  );

  const refused = checkFixedNames(fixes);

  if (refused !== null) {
    return refused;
  }

  await writeImageFixes(image, fixes, run);

  return null;
}

// debugfs reads one command a line, so no name in one can hold a newline.
function checkFixedNames(fixes: ImageFixes): Refused | null {
  const names = [
    ...fixes.linkFixes.map((fix) => fix.path),
    ...fixes.attributeFixes.flatMap((fix) => [
      fix.path,
      ...fix.attributes.map((attribute) => attribute.name),
    ]),
  ];

  return names.some((name) => name.includes('\n'))
    ? buildRefused(
        'BAD_REQUEST',
        'the image has a name with a newline in it, which impd cannot restore',
      )
    : null;
}

async function writeImageFixes(
  image: string,
  fixes: ImageFixes,
  run: CommandRunner,
): Promise<void> {
  if (fixes.linkFixes.length === 0 && fixes.attributeFixes.length === 0) {
    return;
  }

  const directory = dirname(image);
  const commands = join(directory, 'image-fixes');
  const values = join(directory, 'attribute-values');

  rmSync(values, { recursive: true, force: true });
  mkdirSync(values, { mode: 0o700 });

  writeFileSync(
    commands,
    Buffer.concat([
      ...fixes.linkFixes.flatMap((fix) => formatLinkFix(fix)),
      ...fixes.attributeFixes.flatMap((fix, index) => formatAttributeFix(fix, values, index)),
    ]),
    { mode: 0o600 },
  );

  try {
    for (const [index, fix] of fixes.attributeFixes.entries()) {
      for (const [at, attribute] of fix.attributes.entries()) {
        writeFileSync(join(values, `${String(index)}-${String(at)}`), attribute.value);
      }
    }

    const result = await run(['debugfs', '-w', '-f', commands, image]);

    // debugfs exits 0 when a command fails, and its banner is on stderr too
    const failures = result.stderr
      .split('\n')
      .filter((line) => line.trim() !== '' && !/^debugfs \d/v.test(line));

    if (result.exitCode !== 0 || failures.length > 0) {
      throw new Error(`debugfs could not restore a file's attributes: ${failures.join('; ')}`);
    }
  } finally {
    rmSync(commands, { force: true });
    rmSync(values, { recursive: true, force: true });
  }
}

// A name goes in double quotes, with `""` for a quote.
function formatLinkFix(fix: Readonly<LinkFix>): Buffer[] {
  const path = quoteName(`/${fix.path}`, 'latin1');

  return [
    formatCommand(['sif', path, 'mode', `0${fix.mode.toString(8)}`]),
    formatCommand(['sif', path, 'uid', String(fix.uid)]),
    formatCommand(['sif', path, 'gid', String(fix.gid)]),
  ];
}

// A name from the tar is bytes, one character each.
function quoteName(name: string, encoding: 'latin1' | 'utf8'): Buffer {
  return Buffer.from(`"${name.replaceAll('"', '""')}"`, encoding);
}

function formatCommand(words: readonly (string | Buffer)[]): Buffer {
  const parts = words.map((word) => Buffer.from(word));
  const line = parts.flatMap((part, index) => (index === 0 ? [part] : [Buffer.from(' '), part]));

  return Buffer.concat([...line, Buffer.from('\n')]);
}

// Each value is read from a file of its own, which holds it byte for byte.
function formatAttributeFix(fix: Readonly<AttributeFix>, values: string, index: number): Buffer[] {
  const path = quoteName(`/${fix.path}`, 'latin1');

  return fix.attributes.map((attribute, at) => {
    const file = quoteName(join(values, `${String(index)}-${String(at)}`), 'utf8');

    return formatCommand(['ea_set', '-f', file, path, quoteName(attribute.name, 'latin1')]);
  });
}
