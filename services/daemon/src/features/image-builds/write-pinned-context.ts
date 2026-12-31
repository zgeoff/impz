import { writeBuildContext } from '@impz/local-tar';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { BuildEngine } from './build-engine';
import { DOCKERFILE_MAX_BYTES } from './constants';
import { renderPinnedDockerfile } from './dockerfile/dockerfile-check';
import { toDockerfileRefusal } from './dockerfile/to-dockerfile-refusal';
import { pinDockerfileImages } from './pin-dockerfile-images';
import type { BuildPlan } from './read-build-plan';
import type { ImageBuildDeps, Pin } from './types';

interface PinnedContext {
  readonly plan: BuildPlan;
  readonly name: string;
  readonly inputPath: string;
  readonly outputPath: string;
  readonly signal: AbortSignal;
}

interface PinnedContextDeps extends Pick<ImageBuildDeps, 'rules' | 'log'> {
  readonly engine: BuildEngine;
}

export async function writePinnedContext(
  build: Readonly<PinnedContext>,
  deps: Readonly<PinnedContextDeps>,
): Promise<readonly Pin[] | Refused> {
  const context = build.plan.context;
  const signal = build.signal;

  const pinned = await pinDockerfileImages(build.plan.images, deps, signal);

  if (isRefused(pinned)) {
    return pinned;
  }

  const pins = pinned.used.map((pin) => `${pin.use} ${pin.ref} as ${pin.pin}`);

  deps.log.info('image build {name}: image store {store}; pinned {pins}', {
    name: build.name,
    store: pinned.store,
    pins: pins.join(', ') || 'no image',
  });

  const dockerfile = (() => {
    try {
      return renderPinnedDockerfile(context.dockerfile, pinned.pins, pinned.platform);
    } catch (error) {
      return toDockerfileRefusal(error);
    }
  })();

  if (isRefused(dockerfile)) {
    return dockerfile;
  }

  signal.throwIfAborted();

  await writeBuildContext({
    inputPath: build.inputPath,
    outputPath: build.outputPath,
    checked: context,
    dockerfile,
    maxDockerfileBytes: DOCKERFILE_MAX_BYTES,
    signal,
  });

  signal.throwIfAborted();

  return pinned.used;
}
