import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImpdError } from '../../../platform/errors/impd-error';
import { runChecked } from '../../../platform/process/run-command';
import type { TarPathKind, TarUsage } from './types';

export interface WriteImageConfigOptions {
  readonly tarPath: string;
  readonly contents: string;

  // what the tar's listing found of /etc and /etc/imp
  readonly usage: Readonly<Pick<TarUsage, 'etc' | 'etcImp' | 'imageConfig'>>;
}

// A later tar entry replaces an earlier file or link of its name, and mke2fs makes no parent folder,
// so a missing /etc or /etc/imp goes in as an entry. A link at either folder, or a directory at the
// file, is refused: impd's file would land where the link points, or could not replace it.
export async function writeImageConfig(options: Readonly<WriteImageConfigOptions>): Promise<void> {
  const tarPath = options.tarPath;
  const usage = options.usage;

  requireDirectory(usage.etc, '/etc');
  requireDirectory(usage.etcImp, '/etc/imp');
  requireNotDirectory(usage.imageConfig);

  const staging = join(dirname(tarPath), 'image-config');

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, 'etc', 'imp'), { recursive: true, mode: 0o755 });
  writeFileSync(join(staging, 'etc', 'imp', 'image.json'), options.contents, { mode: 0o644 });

  const names = [
    ...(usage.etc === 'missing' ? ['etc'] : []),
    ...(usage.etcImp === 'missing' ? ['etc/imp'] : []),
    'etc/imp/image.json',
  ];

  try {
    await runChecked([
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
    ]);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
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
