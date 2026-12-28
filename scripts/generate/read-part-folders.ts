import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import invariant from 'tiny-invariant';
import { probeStartupValue } from './probe-startup-value';

export function readPartFolders(source: string): Readonly<Record<string, string>> {
  const folders = new Map<string, string>();
  const names = new Set<string>();

  for (const tree of ['features', 'services']) {
    const root = join(source, tree);

    if (!existsSync(root)) {
      continue;
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const name = entry.name;

      invariant(entry.isDirectory(), `Expected a part folder: ${tree}/${name}`);
      invariant(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(name), `Invalid part name: ${name}`);
      invariant(!names.has(name), `Duplicate part name: ${name}`);

      names.add(name);

      const declaration = join(root, name, 'public.ts');

      if (probeStartupValue(tree, join(root, name))) {
        continue;
      }

      // Only the old sender's readers have moved here. The move feature follows in step 16.
      if (
        tree === 'features' &&
        name === 'moves' &&
        !existsSync(declaration) &&
        probeMoveReaders(join(root, name))
      ) {
        continue;
      }

      invariant(
        lstatSync(declaration, { throwIfNoEntry: false })?.isFile() === true,
        `Missing ${tree}/${name}/public.ts`,
      );

      folders.set(name, tree);
    }
  }

  return Object.fromEntries([...folders].toSorted(([left], [right]) => (left < right ? -1 : 1)));
}

const MOVE_READERS = new Set([
  'can-keep-move-grants.test.ts',
  'can-keep-move-grants.ts',
  'check-send-offer.ts',
  'move-header.test.ts',
  'move-header.ts',
  'parse-set-header.ts',
  'read-send-index.ts',
  'sets/annotations-schema.ts',
  'sets/collect-index-artifact-ids.ts',
  'sets/constants.ts',
  'sets/digest-schema.ts',
  'sets/oci-index-schema.ts',
  'sets/to-sha256-digest.ts',
  'sets/types.ts',
]);

function probeMoveReaders(root: string): boolean {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });

  return (
    entries.length > 0 &&
    entries.every((entry) => {
      const path = relative(root, join(entry.parentPath, entry.name));

      return entry.isDirectory() ? path === 'sets' : entry.isFile() && MOVE_READERS.has(path);
    })
  );
}
