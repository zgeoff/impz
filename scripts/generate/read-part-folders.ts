import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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

      // The templates arrive before their feature registers in step 17.
      if (tree === 'features' && name === 'templates' && !existsSync(declaration)) {
        continue;
      }

      invariant(
        lstatSync(declaration, { throwIfNoEntry: false })?.isFile() === true,
        `Missing ${tree}/${name}/public.ts`,
      );

      if (tree === 'features') {
        const design = join(root, name, 'DESIGN.md');

        invariant(
          lstatSync(design, { throwIfNoEntry: false })?.isFile() === true,
          `Missing ${tree}/${name}/DESIGN.md`,
        );
      }

      folders.set(name, tree);
    }
  }

  return Object.fromEntries([...folders].toSorted(([left], [right]) => (left < right ? -1 : 1)));
}
