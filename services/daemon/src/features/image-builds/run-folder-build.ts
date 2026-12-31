import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Image } from '@impz/api';
import { MissingDockerfileError, countTarBytes, listContextEntries } from '@impz/local-tar';
import type { LocalEntry } from '@impz/local-tar';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { normalizeDockerfilePath } from './normalize-dockerfile-path';
import { runTarBuild } from './run-tar-build';
import type { BuildRequest, HelperReport, ImageBuildDeps } from './types';
import { writeContextTar } from './write-context-tar';

interface FolderBuild extends BuildRequest {
  readonly contextDir: string;
}

type FolderBuildDeps = Pick<
  ImageBuildDeps,
  'images' | 'rules' | 'withRoom' | 'settings' | 'nowMs' | 'log'
>;

export async function runFolderBuild(
  deps: Readonly<FolderBuildDeps>,
  build: Readonly<FolderBuild>,
  report: Readonly<HelperReport>,
): Promise<Image | Refused> {
  const refused = await deps.images.checkImage(build);

  if (refused !== null) {
    return refused;
  }

  const entries = await listFolderEntries(build);

  if (isRefused(entries)) {
    return entries;
  }

  const tarBytes = await countTarBytes(entries);

  const maxBytes = deps.settings.maxContextBytes;

  if (tarBytes > maxBytes) {
    return buildRefused(
      'BAD_REQUEST',
      `the build context is ${String(tarBytes)} bytes, over the limit of ${String(Math.floor(maxBytes / 1024 ** 2))} MiB (IMP_BUILD_CONTEXT_MAX_MIB)`,
    );
  }

  const tarPath = join(deps.settings.uploadFolder, `${Bun.randomUUIDv7()}.tar`);

  return deps.withRoom(tarBytes, async () => {
    try {
      await writeContextTar(entries, tarPath, { signal: report.signal, log: deps.log });

      report.setPhase('build');

      return await runTarBuild(deps, { ...build, tarPath }, report);
    } finally {
      rmSync(tarPath, { force: true });
    }
  });
}

async function listFolderEntries(
  build: Readonly<FolderBuild>,
): Promise<readonly LocalEntry[] | Refused> {
  const contextDir = build.contextDir;

  // The CLI sends a path on its own machine, which impd sees only when the two share a
  // filesystem, as in the dev container.
  if (!existsSync(contextDir)) {
    return buildRefused(
      'BAD_REQUEST',
      `build context ${contextDir} does not exist on the impd host; build the image there and use \`impz images add\``,
    );
  }

  const dockerfilePath = normalizeDockerfilePath(build.dockerfile);

  if (isRefused(dockerfilePath)) {
    return dockerfilePath;
  }

  // Docker reads no .dockerignore from a context sent as the request body, so impd packs the
  // context itself, as the CLI does.
  try {
    return await listContextEntries(contextDir, dockerfilePath);
  } catch (error) {
    if (error instanceof MissingDockerfileError) {
      return buildRefused('BAD_REQUEST', error.message);
    }

    throw error;
  }
}
