import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { runChecked } from '../../../platform/process/run-checked';
import type { TarPathKind, TarUsage } from './types';

export interface WriteImageConfigOptions {
  readonly tarPath: string;
  readonly contents: string;
  readonly run: CommandRunner;

  // what the tar's listing found of /etc and /etc/imp, and the fixes its entries ask for
  readonly usage: Readonly<
    Pick<TarUsage, 'etc' | 'etcImp' | 'imageConfig' | 'linkFixes' | 'attributeFixes'>
  >;
}

const IMAGE_CONFIG_PATH = 'etc/imp/image.json';

// A later tar entry replaces an earlier file or link of its name, and mke2fs makes no parent folder,
// so a missing /etc or /etc/imp goes in as an entry. A link at either folder, or a directory at the
// file, is refused. The fixes it returns leave out those for the file it replaces.
export async function writeImageConfig(
  options: Readonly<WriteImageConfigOptions>,
): Promise<Pick<TarUsage, 'linkFixes' | 'attributeFixes'>> {
  const tarPath = options.tarPath;
  const usage = options.usage;

  requireDirectory(usage.etc, '/etc');
  requireDirectory(usage.etcImp, '/etc/imp');
  requireNotDirectory(usage.imageConfig);

  const staging = join(dirname(tarPath), 'image-config');

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, 'etc', 'imp'), { recursive: true, mode: 0o755 });
  writeFileSync(join(staging, IMAGE_CONFIG_PATH), options.contents, { mode: 0o644 });

  const names = [
    ...(usage.etc === 'missing' ? ['etc'] : []),
    ...(usage.etcImp === 'missing' ? ['etc/imp'] : []),
    IMAGE_CONFIG_PATH,
  ];

  try {
    await runChecked(
      [
        'tar',
        '--append',
        '--file',
        tarPath,
        '--directory',
        staging,
        '--no-recursion',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '--mode=u=rwX,go=rX',
        ...names,
      ],
      {},
      options.run,
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  return {
    linkFixes: usage.linkFixes.filter((fix) => fix.path !== IMAGE_CONFIG_PATH),
    attributeFixes: usage.attributeFixes.filter((fix) => fix.path !== IMAGE_CONFIG_PATH),
  };
}

function requireDirectory(kind: TarPathKind, name: string): void {
  if (kind === 'symlink' || kind === 'other') {
    throw new ImpdError('BAD_REQUEST', {
      message: `the image's ${name} is ${kind === 'symlink' ? 'a symlink' : 'not a directory'}; impd writes /etc/imp/image.json there, so it must be a directory`,
    });
  }
}

function requireNotDirectory(kind: TarPathKind): void {
  if (kind === 'directory') {
    throw new ImpdError('BAD_REQUEST', {
      message:
        "the image's /etc/imp/image.json is a directory; impd writes its config there, so it must be a file or absent",
    });
  }
}
