import invariant from 'tiny-invariant';
import type { Config } from '../config';
import type { Builders } from '../imps/images/builders/create-builders';
import { createImageService } from '../imps/images/image-service';
import type { ImageService } from '../imps/images/image-service';
import { createTarStarter } from '../imps/images/rootfs/create-tar-starter';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { createDiskBudget } from '../vm/storage/disk-budget';
import type { DiskBudget } from '../vm/storage/disk-budget';
import { createDiskUsageCache } from '../vm/storage/disk-usage-cache';
import type { DiskUsageCache } from '../vm/storage/disk-usage-cache';
import { createStorageGate } from '../vm/storage/storage-gate';
import type { StorageGate } from '../vm/storage/storage-gate';
import { createImpdCapture } from './create-impd-capture';
import type { CaptureCore, CheckpointCaptureHooks } from './create-impd-capture';
import type { ImpdDeps } from './impd-deps';

export interface ImpdStorage {
  readonly storageGate: StorageGate;
  readonly diskBudget: DiskBudget;
  readonly setBuilders: (builders: Builders) => void;

  // the artifact service and the retention pass are built with the VM runtime
  readonly setArtifacts: (artifacts: ArtifactService) => void;
  readonly readRetention: () => () => Promise<void>;
  readonly setRetention: (run: () => Promise<void>) => void;
  readonly images: ImageService;
  readonly diskUsage: DiskUsageCache;
  readonly createCapture: ReturnType<typeof createImpdCapture>;
}

export function createImpdStorage(
  config: Config,
  deps: Readonly<ImpdDeps>,
  core: CaptureCore,
  hooks: CheckpointCaptureHooks,
): ImpdStorage {
  const storage = deps.storage;
  const storageGate = createStorageGate();
  const zfsCommitDelayMs = config.storageBackend === 'zfs' ? 20_000 : 0;

  const diskBudget = createDiskBudget({
    storage: deps.readDiskSpace === undefined ? storage : { readUsage: deps.readDiskSpace },
    reserveBytes: config.diskReserveBytes,
    releaseDelayMs: zfsCommitDelayMs,
  });

  const buildersHolder: { builders: Builders | null } = { builders: null };
  const artifactsHolder: { artifacts: ArtifactService | null } = { artifacts: null };
  const retentionHolder: { run: (() => Promise<void>) | null } = { run: null };

  const readRetention = (): (() => Promise<void>) => {
    invariant(retentionHolder.run, 'the retention pass is built with the VM runtime');

    return retentionHolder.run;
  };

  const images = createImageService({
    config,
    db: deps.db,
    storage,
    storageGate,
    diskBudget,
    findArtifacts: () => {
      invariant(artifactsHolder.artifacts, 'the artifact service is built with the VM runtime');

      return artifactsHolder.artifacts;
    },
    readRetention,
    readBuilders: () => buildersHolder.builders,
    runCommand: deps.runCommand,
    runStreamed: deps.runStreamed,
    startTar: createTarStarter(deps.spawn),
    countTreeBytes,
    startTimer: startRealTimer,
    clock: { now: deps.clock.now },
    ...deps.images,
  });

  const diskUsage = createDiskUsageCache({
    db: deps.db,
    storage,
    now: deps.clock.now,
    startTimer: deps.clock.schedule,
  });

  return {
    storageGate,
    diskBudget,
    setBuilders: (builders) => {
      buildersHolder.builders = builders;
    },
    readRetention,
    setArtifacts: (artifacts) => {
      artifactsHolder.artifacts = artifacts;
    },
    setRetention: (run) => {
      retentionHolder.run = run;
    },
    images,
    diskUsage,
    createCapture: createImpdCapture(deps, core, storageGate, hooks),
  };
}
