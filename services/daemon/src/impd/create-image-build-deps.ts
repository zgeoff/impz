import { ERROR_STATUS_MAP } from '@impz/api';
import { BUILD_KEEPALIVE_MS, runImageOp } from '../api/run-image-op';
import type { Config } from '../config';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { Principal } from '../platform/caller/types';
import type { ImpQueries } from '../platform/db/open-database';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { requireAllowed } from '../services/access/principal/require-allowed';
import { buildUploadsDir } from '../vm/storage/build-imp-paths';
import type { DiskBudget } from '../vm/storage/disk-budget';
import { buildImageRules } from './build-image-rules';
import { createImageHelpers } from './create-image-helpers';
import type { ImageHelperDeps } from './create-image-helpers';
import type { ImageBuildDeps } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import { tryBuildWork } from './try-build-work';

interface BuildHost extends Pick<ImageHelperDeps, 'db' | 'images' | 'readBuilders'> {
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;
  readonly audit: Pick<ApiAudit, 'record'>;
}

type BuildBoundaries = Pick<ImpdDeps, 'buildUploadTimer' | 'keepaliveMs' | 'keepaliveRepeat'> & {
  readonly clock: Pick<ImpdDeps['clock'], 'now'>;
};

export function createImageBuildDeps(
  config: Pick<Config, 'dataDir' | 'buildContextMaxBytes'>,
  boundaries: Readonly<BuildBoundaries>,
  host: Readonly<BuildHost>,
): ImageBuildDeps {
  const now = boundaries.clock.now;
  const repeat = boundaries.keepaliveRepeat;

  const requireHostManager = async (by: Principal, queries: ImpQueries): Promise<void> => {
    const live = await requireLiveCredential(queries, by, now());

    requireAllowed(live, 'manage', { on: 'host' });
  };

  return {
    images: createImageHelpers({ ...host, requireHostManager, now }),
    rules: buildImageRules(),
    withRoom: (bytes, work) => tryBuildWork(() => host.diskBudget.withRoom(bytes, work)),
    settings: {
      uploadFolder: buildUploadsDir(config.dataDir),
      maxContextBytes: config.buildContextMaxBytes,
    },
    streamBuild: (build, options) =>
      runImageOp(build, {
        ...options,
        now,
        keepaliveMs: boundaries.keepaliveMs ?? BUILD_KEEPALIVE_MS,
        ...(repeat !== undefined && { repeat }),
      }),
    checkHost: (caller) =>
      tryBuildWork(async () => {
        await requireHostManager(caller.principal, host.db);

        return null;
      }),
    recordBuild: (build, failure) => {
      const error = isRefused(failure) ? toImpdError(failure) : failure;

      host.audit.record(
        {
          procedure: 'images.buildStream',
          actor: build.caller,
          imp: null,
          startedAt: build.startedAtMs,
          detail: build.imageName,
        },
        error,
      );
    },
    formatRefusal: (refused) =>
      Response.json(
        { code: refused.code, message: refused.message, data: refused.data },
        { status: ERROR_STATUS_MAP[refused.code] ?? 500 },
      ),
    nowMs: now,
    startTimer:
      boundaries.buildUploadTimer ??
      ((fire, durationMs) => startRealTimer(fire, durationMs, { isUnref: true })),
    log: buildLog(),
  };
}

function toImpdError(refused: Refused): ImpdError {
  return new ImpdError(refused.code, { message: refused.message, data: refused.data });
}

function buildLog(): ImageBuildDeps['log'] {
  const logger = getImpdLogger('image');

  return {
    info: (message, fields) => {
      logger.info(message, fields ?? {});
    },
    warn: (message, fields) => {
      logger.warning(message, fields ?? {});
    },
    error: (message, fields) => {
      logger.error(message, fields ?? {});
    },
  };
}
