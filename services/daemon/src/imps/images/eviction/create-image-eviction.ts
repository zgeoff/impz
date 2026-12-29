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
import type { StorageBackend, StorageUsage } from '../../../vm/storage/storage-backend';
import type { StorageGate } from '../../../vm/storage/storage-gate';
import type { ImageEvictionConfig, ImpsConfig } from '../../imps-config';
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

// An imp that sleeps or wakes moves the usage a little, so the disk must drop this far below the high
// mark before a later pass reports again that no image is left to remove.
const REPORT_MARGIN_PERCENT = 1;

export function createImageEviction(deps: ImageEvictionDeps): ImageEviction {
  const logger = getImpdLogger('image');
  const report = { isMade: false };

  const keptNames = new Set([deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]);

  const reportNoneLeft = (
    usage: Readonly<StorageUsage>,
    marks: Readonly<ImageEvictionConfig>,
  ): void => {
    if (report.isMade) {
      return;
    }

    report.isMade = true;

    logger.warning(
      'image eviction: the disk is {usedPercent}% full, over the high mark of {highPercent}%, and no image is left that may be removed; unpin an image, or remove imps or checkpoints, to free space',
      {
        usedPercent: String(
          Math.floor((usage.usedBytes * 100) / (usage.usedBytes + usage.availableBytes)),
        ),
        highPercent: String(marks.highPercent),
      },
    );
  };

  // The tag view deletes the corresponding labelled hold in the same transaction.
  const dropNames = (image: Readonly<EvictableImage>): Promise<boolean> =>
    withImpTransaction(deps.db, async (trx) => {
      const current = await readEvictableImage(trx, image.id, image.lastUsedAt);

      if (current === undefined || current.names.some((name) => keptNames.has(name))) {
        return false;
      }

      const user = await trx
        .selectFrom('imps')
        .select('id')
        .where('image_name', 'in', current.names)
        .limit(1)
        .executeTakeFirst();

      if (user !== undefined) {
        return false;
      }

      for (const name of current.names) {
        await deps
          .findArtifacts()
          .releaseArtifact(current.id, { tag: { scope: 'images', name } }, trx);
      }

      return true;
    });

  const removeImage = async (
    image: Readonly<EvictableImage>,
  ): Promise<'removed' | 'kept' | 'failed'> => {
    try {
      const isDropped = await deps.storageGate.join(() => dropNames(image));

      if (!isDropped) {
        return 'kept';
      }

      await deps.readRetention()();

      logger.info('image eviction: removed {name} ({size}, last used {lastUsedAt})', {
        name: image.names.join(', '),
        size: formatBytes(image.sizeBytes),
        lastUsedAt: new Date(image.lastUsedAt).toISOString(),
      });

      return 'removed';
    } catch (error) {
      logger.warning('image eviction: could not remove {name}: {error}', {
        name: image.names.join(', '),
        error: getErrorMessage(error),
      });

      return 'failed';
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
      const highPercent = marks.highPercent - REPORT_MARGIN_PERCENT;

      if (!isOverHighMark(first, { ...marks, highPercent })) {
        report.isMade = false;
      }

      return;
    }

    const failed = new Set<string>();

    let usage = first;

    for (let evicted = 0; evicted < MAX_EVICTIONS; evicted += 1) {
      const images = await listEvictableImages(deps.db);
      const users = await deps.db.selectFrom('imps').select('image_name').distinct().execute();

      const inUse = users.map((imp) => imp.image_name).filter((name) => name !== null);

      const next = pickEvictedImage({
        images: images.filter((image) => !failed.has(image.id)),
        keptNames: new Set([...keptNames, ...inUse]),
        now: at,
      });

      if (next === null) {
        // an image that failed to go may go in the next pass
        if (failed.size === 0 && isOverHighMark(usage, marks)) {
          reportNoneLeft(usage, marks);
        }

        return;
      }

      // retention removes the image's files, and the storage frees them, before usage is read again
      const outcome = await removeImage(next);

      if (outcome === 'removed') {
        report.isMade = false;
      } else if (outcome === 'failed') {
        failed.add(next.id);
      }

      usage = await deps.storage.readUsage();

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
