import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { RETIRED_DIRECTORY } from './artifacts/constants';
import {
  buildArtifactsDir,
  buildImagePaths,
  buildImagesDir,
  buildImpPaths,
  buildImpsDir,
} from './build-imp-paths';
import { collectArtifactLeftovers } from './collect-artifact-leftovers';
import { collectSleepStageLeftovers } from './collect-sleep-stage-leftovers';
import { listEntries } from './list-entries';
import { parseStorageKey } from './parse-storage-key';
import { probeHoldingFiles, readDirectoryOrphan } from './probe-holding-files';
import { readTemplateLeftovers } from './read-template-leftovers';
import { removeXfsStaging } from './remove-xfs-staging';
import type {
  DroppedStorage,
  LiveStorage,
  OrphanStorage,
  SweepOptions,
  SweepResult,
} from './storage-backend';

interface XfsSweepContext {
  readonly dataDir: string;

  // the folder where a restore stages an imp's disk
  readonly staging: string;
  readonly resolveKeyDirectory: (key: string) => string;
}

interface OrphanEntry {
  readonly kind: 'imp' | 'image' | 'checkpoint' | 'artifact';
  readonly id: string;
  readonly directory: string;
}

interface StorageListing {
  readonly imps: readonly {
    readonly id: string;
    readonly checkpoints: readonly string[];
    readonly snapshots: readonly string[];
  }[];
  readonly images: readonly string[];
  readonly artifacts: readonly string[];
  readonly diskStages: readonly string[];
}

interface LeftoverPlan {
  readonly dropped: DroppedStorage[];
  readonly orphans: OrphanEntry[];
}

export function createXfsSweep(ctx: XfsSweepContext) {
  const artifactsDir = buildArtifactsDir(ctx.dataDir);
  const imagesDir = buildImagesDir(ctx.dataDir);
  const resolveImpPaths = (impId: string) => buildImpPaths(ctx.dataDir, impId);

  const readListing = (): StorageListing => ({
    imps: listEntries(buildImpsDir(ctx.dataDir)).map((id) => ({
      id,
      checkpoints: listEntries(resolveImpPaths(id).checkpointsDir),
      snapshots: listEntries(resolveImpPaths(id).snapshotDir),
    })),
    images: listEntries(imagesDir),
    artifacts: listEntries(artifactsDir),
    diskStages: listEntries(ctx.staging),
  });

  const toArtifact = (key: string): OrphanEntry => ({
    kind: 'artifact',
    id: key,
    directory: join(artifactsDir, key),
  });

  const planLeftovers = (
    listing: StorageListing,
    live: LiveStorage,
    isOrphans: boolean,
  ): LeftoverPlan => {
    const liveDigests = new Set(
      [...live.imageDigests].map((digest) =>
        basename(buildImagePaths(ctx.dataDir, digest).directory),
      ),
    );

    const liveImps = listing.imps.filter((imp) => live.impIds.has(imp.id));

    const checkpoints = liveImps
      .flatMap((imp) =>
        imp.checkpoints.map((id) => ({
          kind: 'checkpoint' as const,
          id,
          directory: join(resolveImpPaths(imp.id).checkpointsDir, id),
        })),
      )
      .filter((checkpoint) => !live.checkpointIds.has(checkpoint.id));

    const unknownImages = listing.images
      .filter((name) => !name.startsWith('.') && !liveDigests.has(name))
      .map((name) => ({ kind: 'image' as const, id: name, directory: join(imagesDir, name) }));

    const unknownImps = listing.imps
      .filter((imp) => !live.impIds.has(imp.id))
      .map((imp) => ({
        kind: 'imp' as const,
        id: imp.id,
        directory: resolveImpPaths(imp.id).directory,
      }));

    const leftovers = collectArtifactLeftovers(
      listing.artifacts.filter((name) => name !== RETIRED_DIRECTORY),
      live,
    );

    const unknownArtifacts = leftovers.unknown.map((key) => toArtifact(key));

    // a sleep stages in the snapshot folder of its imp, which the sweep reads for each imp it keeps
    const sleepStages = collectSleepStageLeftovers(
      new Map(liveImps.map((imp) => [imp.id, imp.snapshots])),
      live,
    ).map((key): OrphanEntry => ({
      kind: 'artifact',
      id: key,
      directory: ctx.resolveKeyDirectory(key),
    }));

    const unknownTemplates: OrphanEntry[] = readTemplateLeftovers(ctx.dataDir, live);

    // work can remove or rename its files between the listing and the read of the names, so the plan
    // leaves out what is gone
    const unknown: OrphanEntry[] = [
      ...unknownImages,
      ...unknownTemplates,
      ...unknownImps,
      ...checkpoints,
      ...unknownArtifacts,
    ].filter((entry) => existsSync(entry.directory));

    const probeDropped = (entry: OrphanEntry) => isOrphans || !probeHoldingFiles(entry.directory);

    const stages = [...leftovers.staging.map((key) => toArtifact(key)), ...sleepStages].filter(
      (entry) => existsSync(entry.directory),
    );

    return {
      dropped: [...stages, ...unknown.filter((entry) => probeDropped(entry))].map((entry) => ({
        kind: entry.kind,
        id: entry.id,
      })),
      orphans: unknown.filter((entry) => !probeDropped(entry)),
    };
  };

  const readOrphan = (orphan: OrphanEntry): OrphanStorage => {
    const snapshots =
      orphan.kind === 'imp' ? listEntries(resolveImpPaths(orphan.id).checkpointsDir) : [];

    return readDirectoryOrphan(orphan.kind, orphan.id, orphan.directory, snapshots);
  };

  const removeLeftover = (dropped: DroppedStorage, live: LiveStorage): void => {
    if (dropped.kind === 'image') {
      rmSync(join(imagesDir, dropped.id), { recursive: true, force: true });
    }

    if (dropped.kind === 'artifact') {
      // a key of the old layout names its folder where that layout keeps it
      const directory =
        parseStorageKey(dropped.id).kind === 'artifact'
          ? join(artifactsDir, dropped.id)
          : ctx.resolveKeyDirectory(dropped.id);

      rmSync(directory, { recursive: true, force: true });
    }

    if (dropped.kind === 'imp') {
      rmSync(resolveImpPaths(dropped.id).directory, { recursive: true, force: true });
    }

    if (dropped.kind === 'checkpoint') {
      for (const impId of live.impIds) {
        rmSync(join(resolveImpPaths(impId).checkpointsDir, dropped.id), {
          recursive: true,
          force: true,
        });
      }
    }
  };

  // The listing comes before the names. Work that starts after it has files that no list shows, and
  // work that started before it has its names by then.
  const removeLeftovers = async (
    readLive: () => Promise<LiveStorage>,
    options: Readonly<SweepOptions>,
  ): Promise<SweepResult> => {
    const listing = readListing();

    const live = await readLive();

    const plan = planLeftovers(listing, live, options.isOrphans);
    const kept = plan.orphans.map((orphan) => readOrphan(orphan));

    // nothing awaits between this check and the removals
    await options.beforeDrop?.();

    if (!options.isDryRun) {
      removeXfsStaging(ctx.staging, listing.diskStages, live.openOperationIds);

      for (const leftover of plan.dropped) {
        removeLeftover(leftover, live);
      }
    }

    return { dropped: plan.dropped, kept };
  };

  return { removeLeftovers };
}
