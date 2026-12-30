import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import invariant from 'tiny-invariant';
import { probeStartupValue } from './probe-startup-value';

// Disk forks arrive before forks registers in step 17.6.
const UNREGISTERED_FORK_FILES = new Set([
  'build-source-changed-error.ts',
  'create-disk-fork.test.ts',
  'create-disk-fork.ts',
  'require-copy-source.ts',
  'require-same-copy-source.ts',
  'resolve-fork-input.ts',
  'resolve-live-fork-input.ts',
  'to-copy-target.ts',
  'types.ts',
]);

// The move readers, claims and host trust arrive before moves registers in step 16.
const UNREGISTERED_MOVE_FILES = new Set([
  'can-keep-move-grants.test.ts',
  'can-keep-move-grants.ts',
  'check-send-offer.ts',
  'claim-and-halt.ts',
  'move-claims.ts',
  'move-header.test.ts',
  'move-header.ts',
  'parse-set-header.ts',
  'read-send-index.ts',
  'remove-staged-imp.test.ts',
  'remove-staged-imp.ts',
  'require-parsed-header.ts',
  'sets/annotations-schema.ts',
  'sets/collect-index-artifact-ids.ts',
  'sets/constants.ts',
  'sets/digest-schema.ts',
  'sets/oci-index-schema.ts',
  'sets/to-sha256-digest.ts',
  'sets/types.ts',
  'settle-move-operations.ts',
  'trust/build-content-digest.ts',
  'trust/build-signature-base.test.ts',
  'trust/build-signature-base.ts',
  'trust/build-token-cursor.ts',
  'trust/constants.ts',
  'trust/create-trust-bundle.ts',
  'trust/find-signature-param.ts',
  'trust/find-signing-key.ts',
  'trust/format-quoted-string.ts',
  'trust/format-signature-params.ts',
  'trust/is-content-digest-matching.test.ts',
  'trust/is-content-digest-matching.ts',
  'trust/load-or-create-host-key.test.ts',
  'trust/load-or-create-host-key.ts',
  'trust/parse-content-digest.test.ts',
  'trust/parse-content-digest.ts',
  'trust/parse-signature-input.test.ts',
  'trust/parse-signature-input.ts',
  'trust/parse-signature.test.ts',
  'trust/parse-signature.ts',
  'trust/pick-trust-action.test.ts',
  'trust/pick-trust-action.ts',
  'trust/sign-message.test.ts',
  'trust/sign-message.ts',
  'trust/types.ts',
]);

const UNREGISTERED_FILES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['forks', UNREGISTERED_FORK_FILES],
  ['moves', UNREGISTERED_MOVE_FILES],
]);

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

      const unregistered = tree === 'features' ? UNREGISTERED_FILES.get(name) : undefined;

      if (
        unregistered !== undefined &&
        !existsSync(declaration) &&
        probeUnregisteredFeature(join(root, name), unregistered)
      ) {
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

function probeUnregisteredFeature(root: string, files: ReadonlySet<string>): boolean {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });

  const folders = new Set([...files].map((file) => dirname(file)));

  return (
    entries.length > 0 &&
    entries.every((entry) => {
      const path = relative(root, join(entry.parentPath, entry.name));

      return entry.isDirectory() ? folders.has(path) : entry.isFile() && files.has(path);
    })
  );
}
