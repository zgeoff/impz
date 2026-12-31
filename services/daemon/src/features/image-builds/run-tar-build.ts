import { rmSync, statSync } from 'node:fs';
import type { Image } from '@impz/api';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { createBuildEngine } from './build-engine';
import { formatPinFailure } from './format-pin-failure';
import { normalizeDockerfilePath } from './normalize-dockerfile-path';
import { readBuildPlan } from './read-build-plan';
import type { BuildPlan } from './read-build-plan';
import { runGuestBuild } from './run-guest-build';
import type { BuildRequest, Helper, HelperReport, ImageBuildDeps } from './types';
import { writePinnedContext } from './write-pinned-context';

interface TarBuild extends BuildRequest {
  readonly tarPath: string;
}

type TarBuildDeps = Pick<ImageBuildDeps, 'images' | 'rules' | 'withRoom' | 'nowMs' | 'log'>;

export async function runTarBuild(
  deps: Readonly<TarBuildDeps>,
  build: Readonly<TarBuild>,
  report: Readonly<HelperReport>,
): Promise<Image | Refused> {
  const signal = report.signal;

  const refused = await deps.images.checkImage(build);

  if (refused !== null) {
    return refused;
  }

  const dockerfilePath = normalizeDockerfilePath(build.dockerfile);

  if (isRefused(dockerfilePath)) {
    return dockerfilePath;
  }

  const pinnedPath = `${build.tarPath}.rewritten`;

  // the pinned context is a second copy of the tar
  const roomBytes = statSync(build.tarPath).size;

  try {
    return await deps.withRoom(roomBytes, async () => {
      const plan = await readBuildPlan(build.tarPath, dockerfilePath, signal);

      if (isRefused(plan)) {
        return plan;
      }

      return deps.images.withHelper({ imageName: build.name, by: build.by, signal }, (helper) =>
        runInHelper(deps, { ...build, plan, pinnedPath }, helper, report),
      );
    });
  } finally {
    rmSync(pinnedPath, { force: true });
  }
}

interface HelperBuild extends TarBuild {
  readonly plan: BuildPlan;
  readonly pinnedPath: string;
}

async function runInHelper(
  deps: Readonly<TarBuildDeps>,
  build: Readonly<HelperBuild>,
  helper: Helper,
  report: Readonly<HelperReport>,
): Promise<Image | Refused> {
  const signal = report.signal;

  // the helper took a while to boot, and the caller's token or the name may have gone since
  const late = await deps.images.checkImage(build);

  if (late !== null) {
    return late;
  }

  report.setBuilder(helper.name);

  const startedAtMs = deps.nowMs();
  const engine = createBuildEngine(helper.exec, deps);

  const pins = await writePinnedContext(
    {
      plan: build.plan,
      name: build.name,
      inputPath: build.tarPath,
      outputPath: build.pinnedPath,
      signal,
    },
    { ...deps, engine },
  );

  if (isRefused(pins)) {
    return pins;
  }

  const missing = await engine.loadFrontend(signal);

  if (missing !== null) {
    return missing;
  }

  const pinnedAtMs = deps.nowMs();

  const failed = await runGuestBuild(helper.exec, {
    tarPath: build.pinnedPath,
    dockerfile: build.plan.context.dockerfilePath,
    tag: deps.images.buildTag,
    signal,
    output: report.output,
  });

  if (failed !== null) {
    return buildRefused('BUILD_FAILED', formatPinFailure(failed.message, pins), {
      ...failed.failure,
    });
  }

  const builtAtMs = deps.nowMs();

  report.setPhase('unpack');

  const image = await helper.writeImage(
    { name: build.name, by: build.by, ref: `imp/${build.name}:latest` },
    signal,
  );

  deps.log.info('image build {name}: pins={pinsMs}ms build={buildMs}ms image={imageMs}ms', {
    name: build.name,
    pinsMs: Math.round(pinnedAtMs - startedAtMs),
    buildMs: Math.round(builtAtMs - pinnedAtMs),
    imageMs: Math.round(deps.nowMs() - builtAtMs),
  });

  return image;
}
