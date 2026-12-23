import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_IMAGES } from './e2e-images';
import { FIXTURES_DIR, REPO_ROOT } from './instance';
import type { DevInstance } from './instance';
import { listImages, runImpWith } from './run-imp';
import type { FixtureImage } from './suites';

interface Build {
  readonly directory: string;
  readonly file?: string;

  readonly hashed: boolean;
}

interface Pull {
  readonly reference: string;
}

const BUILDS: Readonly<Record<FixtureImage, Build | Pull>> = {
  // pulled, so a move over a set finds the same digest on both hosts
  'e2e-busybox': { reference: E2E_IMAGES.busybox },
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

  if ('reference' in build || !build.hashed) {
    return image;
  }

  let name = names.get(image);

  if (name === undefined) {
    name = `${image}-${readSourceHash(build)}`;

    names.set(image, name);
  }

  return name;
}

// Makes each image that the target lacks: it builds a fixture image and pulls a registry one. Two
// hosts hold a pulled image under one digest, the registry's, and two builds of a fixture differ.
export async function createMissingImages(
  images: readonly FixtureImage[],
  target: DevInstance,
): Promise<void> {
  const existing = await listImages(target);

  const have = new Set(existing.map((row) => row.name));

  for (const image of images) {
    const name = resolveImageName(image);

    if (have.has(name)) {
      continue;
    }

    const build = BUILDS[image];
    const started = Date.now();

    if ('reference' in build) {
      await runImpWith({ target }, 'images', 'add', build.reference, '--name', name, '--human');

      console.log(`    image ${name} pulled in ${String(Date.now() - started)} ms`);
      continue;
    }

    const fileArgs = build.file === undefined ? [] : ['--file', build.file];

    await runImpWith(
      { target },
      'images',
      'build',
      build.directory,
      '--name',
      name,
      ...fileArgs,
      '--human',
    );

    console.log(`    image ${name} built in ${String(Date.now() - started)} ms`);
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
