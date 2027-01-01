import { formatBytes, getErrorMessage } from '@impz/shared';
import { FALLBACK_DEFAULT_IMAGE } from '../constants';
import type { DiskRoom, EvictableImage, EvictionMarks, ImagesDeps } from '../types';
import { isOverHighMark } from './is-over-high-mark';
import { isOverLowMark } from './is-over-low-mark';
import { pickEvictedImage } from './pick-evicted-image';

export interface ImageEviction {
  readonly runEviction: () => Promise<void>;
}

export type ImageEvictionDeps = Pick<
  ImagesDeps,
  'config' | 'store' | 'storage' | 'readRetention' | 'clock' | 'log'
>;

// A pass is bounded, so an image that retention cannot remove never keeps it from ending.
const MAX_EVICTIONS = 1000;

// An imp that sleeps or wakes moves the usage a little, so the disk must drop this far below the high
// mark before a later pass reports again that no image is left to remove.
const REPORT_MARGIN_PERCENT = 1;

export function createImageEviction(deps: ImageEvictionDeps): ImageEviction {
  const log = deps.log;
  const report = { isMade: false };

  const keptNames = new Set([deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]);

  const reportNoneLeft = (usage: Readonly<DiskRoom>, marks: Readonly<EvictionMarks>): void => {
    if (report.isMade) {
      return;
    }

    report.isMade = true;

    log.warn(
      'image eviction: the disk is {usedPercent}% full, over the high mark of {highPercent}%, and no image is left that may be removed; unpin an image, or remove imps or checkpoints, to free space',
      {
        usedPercent: String(
          Math.floor((usage.usedBytes * 100) / (usage.usedBytes + usage.availableBytes)),
        ),
        highPercent: String(marks.highPercent),
      },
    );
  };

  const dropNames = (image: Readonly<EvictableImage>): Promise<boolean> =>
    deps.store.transact(async (store) => {
      const [current] = await store.listEvictableImages(image);

      if (current === undefined || current.names.some((name) => keptNames.has(name))) {
        return false;
      }

      const inUse = await store.listUsedNames();

      if (current.names.some((name) => inUse.includes(name))) {
        return false;
      }

      for (const name of current.names) {
        await store.removeImageName(current.id, name);
      }

      return true;
    });

  const removeImage = async (
    image: Readonly<EvictableImage>,
  ): Promise<'removed' | 'kept' | 'failed'> => {
    try {
      const isDropped = await dropNames(image);

      if (!isDropped) {
        return 'kept';
      }

      await deps.readRetention()();

      log.info('image eviction: removed {name} ({size}, last used {lastUsedAt})', {
        name: image.names.join(', '),
        size: formatBytes(image.sizeBytes),
        lastUsedAt: new Date(image.lastUsedAt).toISOString(),
      });

      return 'removed';
    } catch (error) {
      log.warn('image eviction: could not remove {name}: {error}', {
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

    await deps.store.updateImpImageUse(at);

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
      const images = await deps.store.listEvictableImages();
      const inUse = await deps.store.listUsedNames();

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
