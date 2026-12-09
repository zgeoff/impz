import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, REPO_ROOT } from './instance';
import type { DevInstance } from './instance';
import { pickImageStock } from './pick-image-stock';
import { listImages, runImpWith } from './run-imp';
import type { FixtureImage } from './suites';

interface Build {
  readonly directory: string;
  readonly file?: string;

  readonly hashed: boolean;
}

const BUILDS: Readonly<Record<FixtureImage, Build>> = {
  base: { directory: join(REPO_ROOT, 'images', 'base'), hashed: false },
  'e2e-tiny': { directory: join(FIXTURES_DIR, 'tiny'), hashed: true },
  'e2e-bare': { directory: join(FIXTURES_DIR, 'tiny'), file: 'Dockerfile.bare', hashed: true },
  'e2e-ws': { directory: join(FIXTURES_DIR, 'ws'), hashed: true },
  'e2e-git': { directory: join(FIXTURES_DIR, 'git'), hashed: true },
  'e2e-ra': { directory: join(FIXTURES_DIR, 'ra'), hashed: true },
};

const names = new Map<FixtureImage, string>();

export function resolveImageName(image: FixtureImage): string {
  const build = BUILDS[image];

  if (!build.hashed) {
    return image;
  }

  let name = names.get(image);

  if (name === undefined) {
    name = `${image}-${readSourceHash(build)}`;

    names.set(image, name);
  }

  return name;
}

// Builds each image that the target lacks. With a `source`, the target holds each image under the
// digest that the source has, since a move checks the digest: an image of the same name with
// another digest is replaced, and a build that still differs fails here, not at the move.
export async function createMissingImages(
  images: readonly FixtureImage[],
  target: DevInstance,
  source?: DevInstance,
): Promise<void> {
  const existing = await listImages(target);

  const sourceImages = source === undefined ? [] : await listImages(source);

  const have = new Map(existing.map((row) => [row.name, row.digest]));
  const sourceDigests = new Map(sourceImages.map((row) => [row.name, row.digest]));

  for (const image of images) {
    const name = resolveImageName(image);
    const stock = pickImageStock(have, name, sourceDigests.get(name));

    if (stock === 'keep') {
      continue;
    }

    if (stock === 'replace') {
      await runImpWith({ target }, 'image', 'rm', name);
    }

    const build = BUILDS[image];
    const fileArgs = build.file === undefined ? [] : ['--file', build.file];
    const started = Date.now();

    await runImpWith({ target }, 'image', 'build', build.directory, '--name', name, ...fileArgs);

    console.log(`    image ${name} built in ${String(Date.now() - started)} ms`);

    const wanted = sourceDigests.get(name);

    if (wanted !== undefined) {
      const rows = await listImages(target);

      const built = rows.find((row) => row.name === name);

      if (built?.digest !== wanted) {
        throw new Error(
          `${name} on the target has the digest ${built?.digest ?? 'none'}, not the source's ${wanted}, so a move refuses it`,
        );
      }
    }
  }
}

function readSourceHash(build: Build): string {
  const hash = createHash('sha256').update(build.file ?? 'Dockerfile');
  const paths = readdirSync(build.directory, { recursive: true, encoding: 'utf8' }).toSorted();

  for (const path of paths) {
    const full = join(build.directory, path);

    if (statSync(full).isFile()) {
      hash.update(`\0${path}\0`).update(readFileSync(full));
    }
  }

  return hash.digest('hex').slice(0, 8);
}
