import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatStepValues } from '../lib/format-step-values.ts';
import { getStepEnv } from '../lib/get-step-env.ts';

interface PackageManifest {
  readonly name: string;
  readonly version: string;
}

interface PackedPackage {
  readonly folder: string;
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly sha256: string;
}

interface PackageToList {
  readonly folder: string;

  // the variable of the repo that turns the package on after its first publish by hand; the client
  // is always on
  readonly enabledBy: string | null;

  // the folder under the root that holds the tarball once packed
  readonly packedIn: string;
}

const packages: readonly PackageToList[] = [
  { folder: 'packages/client', enabledBy: null, packedIn: 'release-npm' },
  { folder: 'packages/testing', enabledBy: 'TESTING_ENABLED', packedIn: 'build/npm' },
  { folder: 'packages/pulumi', enabledBy: 'PULUMI_ENABLED', packedIn: 'build/npm' },
];

// Lists, in the shape that the shared npm-publish.yml reads, each package that the repo has turned
// on, with the SHA-256 of its tarball, and gathers the tarballs into release-npm/. The publish job
// installs nothing, so it publishes only what this list names.
function main(): void {
  const root = getStepEnv(process.env, 'GITHUB_WORKSPACE');
  const outputs = getStepEnv(process.env, 'GITHUB_OUTPUT');
  const target = join(root, 'release-npm');

  const listed = packages
    .filter((entry) => entry.enabledBy === null || process.env[entry.enabledBy] === 'true')
    .map((entry) => {
      const manifest = readManifest(join(root, entry.folder, 'package.json'));
      const file = toTarballName(manifest.name, manifest.version);

      if (entry.packedIn !== 'release-npm') {
        copyFileSync(join(root, entry.packedIn, file), join(target, file));
      }

      return buildPackedPackage(entry.folder, manifest, file, readFileSync(join(target, file)));
    });

  appendFileSync(outputs, formatStepValues({ packed: JSON.stringify(listed) }));
}

function toTarballName(name: string, version: string): string {
  return `${name.replace(/^@/u, '').replace('/', '-')}-${version}.tgz`;
}

function buildPackedPackage(
  folder: string,
  manifest: PackageManifest,
  file: string,
  tarball: Uint8Array,
): PackedPackage {
  return {
    folder,
    name: manifest.name,
    version: manifest.version,
    file,
    sha256: createHash('sha256').update(tarball).digest('hex'),
  };
}

function readManifest(path: string): PackageManifest {
  const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));

  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('name' in manifest) ||
    typeof manifest.name !== 'string' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  ) {
    throw new Error(`${path} holds no name and version`);
  }

  return { name: manifest.name, version: manifest.version };
}

if (import.meta.main) {
  main();
}
