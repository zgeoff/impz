import { formatBytes, getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import {
  listEvictableImages,
  readEvictableImage,
  updateHeldImageUse,
} from '../../../platform/db/list-evictable-images';
import type { EvictableImage } from '../../../platform/db/list-evictable-images';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import type { StorageGate } from '../../../vm/storage/storage-gate';
import type { ImpsConfig } from '../../imps-config';
import { FALLBACK_DEFAULT_IMAGE } from '../create-image-adds';
import { isOverHighMark } from './is-over-high-mark';
import { isOverLowMark } from './is-over-low-mark';
import { pickEvictedImage } from './pick-evicted-image';

export interface ImageEviction {
  readonly runEviction: () => Promise<void>;
}

export interface ImageEvictionDeps {
  readonly config: Pick<ImpsConfig, 'imageEviction' | 'defaultImage'>;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'readUsage'>;
  readonly findArtifacts: () => Pick<ArtifactService, 'releaseArtifact'>;

  // runs the retention reconciler and waits for its pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly clock: Pick<Clock, 'now'>;
}

// A pass is bounded, so an image that retention cannot remove never keeps it from ending.
const MAX_EVICTIONS = 1000;

export function createImageEviction(deps: ImageEvictionDeps): ImageEviction {
  const logger = getImpdLogger('image');

  // drops the names of the image, unless it gained a holder, an alias or a use since it was picked
  const dropNames = (image: Readonly<EvictableImage>): Promise<boolean> =>
    withImpTransaction(deps.db, async (trx) => {
      const current = await readEvictableImage(trx, image.id, image.lastUsedAt);

      if (current === undefined) {
        return false;
      }

      for (const name of current.names) {
        await deps
          .findArtifacts()
          .releaseArtifact(current.id, { tag: { scope: 'images', name } }, trx);
      }

      return true;
    });

  const removeImage = async (image: Readonly<EvictableImage>): Promise<boolean> => {
    try {
      const isDropped = await deps.storageGate.join(() => dropNames(image));

      if (!isDropped) {
        return false;
      }

      await deps.readRetention()();

      logger.info('image eviction: removed {name} ({size}, last used {lastUsedAt})', {
        name: image.names.join(', '),
        size: formatBytes(image.sizeBytes),
        lastUsedAt: new Date(image.lastUsedAt).toISOString(),
      });

      return true;
    } catch (error) {
      logger.warning('image eviction: could not remove {name}: {error}', {
        name: image.names.join(', '),
        error: getErrorMessage(error),
      });

      return false;
    }
  };

  const runOnce = async (): Promise<void> => {
    const marks = deps.config.imageEviction;

    if (marks === null) {
      return;
    }

    const at = deps.clock.now();

    await updateHeldImageUse(deps.db, at);

    const first = await deps.storage.readUsage();

    if (!isOverHighMark(first, marks)) {
      return;
    }

    const keptNames = new Set([deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]);
    const skipped = new Set<string>();

    for (let evicted = 0; evicted < MAX_EVICTIONS; evicted += 1) {
      const images = await listEvictableImages(deps.db);

      const next = pickEvictedImage({
        images: images.filter((image) => !skipped.has(image.id)),
        keptNames,
        now: at,
      });

      if (next === null) {
        return;
      }

      // retention removes the image's files, and the storage frees them, before usage is read again
      if (!(await removeImage(next))) {
        skipped.add(next.id);
      }

      const usage = await deps.storage.readUsage();

      if (!isOverLowMark(usage, marks)) {
        return;
      }
    }
  };

  const passes: { running: Promise<void> | undefined; isQueued: boolean } = {
    running: undefined,
    isQueued: false,
  };

  const runPasses = async (): Promise<void> => {
    try {
      do {
        passes.isQueued = false;

        await runOnce();
      } while (passes.isQueued);
    } finally {
      passes.running = undefined;
    }
  };

  return {
    runEviction: () => {
      if (passes.running !== undefined) {
        passes.isQueued = true;

        return passes.running;
      }

      passes.running = runPasses();

      return passes.running;
    },
  };
}
