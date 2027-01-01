import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { StartTimer } from '../platform/process/start-timer';
import type { BuilderExecBackend, Builders, Images } from '../services/images/types';
import { createImageBuilders } from './create-image-builders';
import type { ImageBuildersDeps } from './create-image-builders';
import { makeBuilderExec } from './make-builder-exec';

interface BuilderWiring extends Pick<ImageBuildersDeps, 'db'> {
  readonly agent?: Partial<BuilderExecBackend>;
  readonly reconcilerTimer?: StartTimer;
}

interface BuilderRuntime extends Pick<
  ImageBuildersDeps,
  'openClaims' | 'stopping' | 'testRegistry'
> {
  readonly governed: Pick<ImageBuildersDeps, 'creates'> & {
    readonly imps: Pick<ImageBuildersDeps['imps'], 'destroyImpId'> & {
      readonly openGuest: OpenImpGuest;
    };
  };
  readonly images: Pick<Images, 'resolveImage'> & {
    readonly ensureBuilderImage: ImageBuildersDeps['ensureImage'];
  };
}

export function wireImageBuilders(
  config: ImageBuildersDeps['config'],
  deps: BuilderWiring,
  runtime: BuilderRuntime,
): Builders {
  const imps = runtime.governed.imps;

  return createImageBuilders({
    ...runtime,
    config,
    db: deps.db,
    imps: {
      destroyImpId: imps.destroyImpId,
      openBuilderExec: makeBuilderExec({ openGuest: imps.openGuest, startTimer: startRealTimer }),
      ...deps.agent,
    },
    creates: runtime.governed.creates,
    ensureImage: runtime.images.ensureBuilderImage,
    ...(deps.reconcilerTimer !== undefined && { startTimer: deps.reconcilerTimer }),
  });
}
