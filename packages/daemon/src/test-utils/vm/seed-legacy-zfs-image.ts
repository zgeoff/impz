import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandRunner } from '../../platform/process/command-runner';
import { toDigestHex } from '../../vm/storage/build-imp-paths';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';

interface LegacyZfsHost {
  readonly run: CommandRunner;
  readonly dataDir: string;
  readonly root: string;
}

// An image dataset in the layout of a host that has not made one since the migration: a dataset
// `<root>/images/<hex>` mounted at `images/<hex>`, with the `@base` snapshot that its clones come
// from.
export async function seedLegacyZfsImage(
  host: Readonly<LegacyZfsHost>,
  digest: string,
  write: (directory: string) => Promise<void>,
): Promise<void> {
  const zfs = createZfsCommands(host.run);
  const name = `${host.root}/images/${toDigestHex(digest)}`;
  const directory = join(host.dataDir, 'images', toDigestHex(digest));

  await zfs.create(name);

  mkdirSync(directory, { recursive: true });

  await zfs.mount(name, directory);

  await write(directory);

  await zfs.snapshot(`${name}@base`);
}
