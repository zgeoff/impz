import { existsSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import invariant from 'tiny-invariant';
import { buildArtifactsDir, buildImpPaths, buildImpsDir, toDigestHex } from '../build-imp-paths';
import { buildLegacyTemplateKey } from '../build-legacy-template-key';
import { collectArtifactLeftovers } from '../collect-artifact-leftovers';
import { collectSleepStageLeftovers } from '../collect-sleep-stage-leftovers';
import { parseStorageKey } from '../parse-storage-key';
import { probeHoldingFiles, readDirectoryOrphan } from '../probe-holding-files';
import { readTemplateLeftovers } from '../read-template-leftovers';
import { resolveSleepKeyDirectory } from '../resolve-sleep-key-directory';
import type {
  DroppedStorage,
  LiveStorage,
  OrphanStorage,
  SweepOptions,
  SweepResult,
} from '../storage-backend';
import {
  CHECKPOINT_SNAPSHOT,
  getChildId,
  getSnapshotId,
  listChildren,
  parseZfsMounts,
} from './zfs-commands';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsSweepContext {
  readonly zfs: ZfsCommands;
  readonly dataDir: string;
  readonly root: string;
  readonly datasets: {
    readonly disks: string;
    readonly images: string;
    readonly artifacts: string;
    readonly staging: string;
  };
  readonly heldSnapshots: ReadonlySet<string>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly readMounts: () => string;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly buildDiskDir: (impId: string) => string;
  readonly buildImageDir: (digest: string) => string;
  readonly removeMountDir: (directory: string) => void;
  readonly resolveSnapshotDir: (impId: string) => string;
}

const FORK_SNAPSHOT = /@fork-[^@]+$/u;
const BACKUP_SNAPSHOT = /@bk-[^@]+$/u;
const MOVE_SNAPSHOT = /@mv-[^@]+$/u;

interface OrphanDir {
  readonly kind: 'imp' | 'memory' | 'artifact';
  readonly id: string;
  readonly directory: string;
}

interface LeftoverPlan {
  readonly snapshots: readonly ZfsEntry[];
  readonly disks: readonly ZfsEntry[];
  readonly images: readonly ZfsEntry[];
  readonly artifacts: readonly ZfsEntry[];

  // the keys of the staging folders of sleeps that ended, in the snapshot folders of their imps
  readonly sleepStages: readonly string[];
  readonly impDirs: readonly string[];

  // the folders of boot templates that an older impd built, which no row names
  readonly templateDirs: readonly string[];
  readonly memDirs: readonly string[];
  readonly orphans: readonly ZfsEntry[];
  readonly orphanCheckpoints: readonly ZfsEntry[];
  readonly orphanDirs: readonly OrphanDir[];
}

export function createZfsSweep(ctx: ZfsSweepContext) {
  const planLeftovers = (
    entries: readonly ZfsEntry[],
    live: LiveStorage,
    isOrphans: boolean,
  ): LeftoverPlan => {
    const liveDigests = new Set([...live.imageDigests].map((digest) => toDigestHex(digest)));

    const unknownDisks = listChildren(entries, ctx.datasets.disks).filter(
      (disk) => !live.impIds.has(getChildId(disk.name, ctx.datasets.disks)),
    );

    const unknownImages = listChildren(entries, ctx.datasets.images).filter(
      (image) => !liveDigests.has(getChildId(image.name, ctx.datasets.images)),
    );

    const artifactEntries = listChildren(entries, ctx.datasets.artifacts);

    const leftovers = collectArtifactLeftovers(
      artifactEntries.map((artifact) => getChildId(artifact.name, ctx.datasets.artifacts)),
      live,
    );

    const toArtifactEntries = (keys: readonly string[]) =>
      artifactEntries.filter((artifact) =>
        keys.includes(getChildId(artifact.name, ctx.datasets.artifacts)),
      );

    const sleepStages = collectSleepStageLeftovers(
      new Map(
        [...live.impIds].map((impId) => {
          const directory = ctx.resolveSnapshotDir(impId);

          return [impId, existsSync(directory) ? readdirSync(directory) : []];
        }),
      ),
      live,
    );

    const stagedArtifacts = toArtifactEntries(leftovers.staging);
    const unknownArtifacts = toArtifactEntries(leftovers.unknown);
    const orphans = [...unknownDisks, ...unknownImages, ...unknownArtifacts];

    const orphanNames = new Set(orphans.map((orphan) => orphan.name));

    const isLiveCheckpoint = (snapshot: ZfsEntry) =>
      CHECKPOINT_SNAPSHOT.test(snapshot.name) &&
      live.checkpointIds.has(getSnapshotId(snapshot.name));

    const isOnOrphan = (snapshot: ZfsEntry) => orphanNames.has(getSnapshotDataset(snapshot.name));

    const isOrphanCheckpoint = (snapshot: ZfsEntry) =>
      CHECKPOINT_SNAPSHOT.test(snapshot.name) && !isLiveCheckpoint(snapshot);

    const isDead = (snapshot: ZfsEntry) => {
      if (isOnOrphan(snapshot)) {
        return isOrphans && !snapshot.name.endsWith('@base') && !isLiveCheckpoint(snapshot);
      }

      return (
        FORK_SNAPSHOT.test(snapshot.name) ||
        BACKUP_SNAPSHOT.test(snapshot.name) ||
        (MOVE_SNAPSHOT.test(snapshot.name) && !ctx.heldSnapshots.has(snapshot.name)) ||
        (isOrphans && isOrphanCheckpoint(snapshot))
      );
    };

    const unmarked = entries.filter(
      (entry) =>
        entry.type === 'snapshot' &&
        !entry.deferDestroy &&
        !entry.name.startsWith(`${ctx.datasets.staging}/`),
    );

    const snapshots = unmarked.filter((entry) => isDead(entry));

    const orphanCheckpoints = isOrphans
      ? []
      : unmarked.filter((entry) => !isOnOrphan(entry) && isOrphanCheckpoint(entry));

    const keptDisks = isOrphans ? [] : unknownDisks;

    const keptImpIds = new Set(keptDisks.map((disk) => getChildId(disk.name, ctx.datasets.disks)));

    const listUnknownDirs = (kind: OrphanDir['kind'], parent: string): OrphanDir[] =>
      (existsSync(parent) ? readdirSync(parent).toSorted() : [])
        .filter((id) => !live.impIds.has(id) && !keptImpIds.has(id))
        .map((id) => ({ kind, id, directory: join(parent, id) }));

    const unknownDirs = [
      ...listUnknownDirs('imp', buildImpsDir(ctx.dataDir)),
      ...listUnknownDirs('memory', join(ctx.dataDir, 'mem')),
    ];

    const unknownTemplates: OrphanDir[] = readTemplateLeftovers(ctx.dataDir, live);
    const probeDirDropped = (entry: OrphanDir) => isOrphans || !probeHoldingFiles(entry.directory);
    const droppedDirs = unknownDirs.filter((entry) => probeDirDropped(entry));

    return {
      snapshots,
      disks: isOrphans ? unknownDisks : [],
      images: isOrphans ? unknownImages : [],
      artifacts: isOrphans ? [...stagedArtifacts, ...unknownArtifacts] : stagedArtifacts,
      sleepStages,
      impDirs: droppedDirs.filter((entry) => entry.kind === 'imp').map((entry) => entry.id),
      memDirs: droppedDirs.filter((entry) => entry.kind === 'memory').map((entry) => entry.id),
      templateDirs: isOrphans ? unknownTemplates.map((entry) => entry.directory) : [],
      orphans: isOrphans ? [] : orphans,
      orphanCheckpoints,
      orphanDirs: [
        ...unknownDirs.filter((entry) => !probeDirDropped(entry)),
        ...(isOrphans ? [] : unknownTemplates),
      ],
    };
  };

  const toDropped = (plan: LeftoverPlan): DroppedStorage[] => [
    ...plan.snapshots.map((snapshot) =>
      CHECKPOINT_SNAPSHOT.test(snapshot.name)
        ? { kind: 'checkpoint' as const, id: getSnapshotId(snapshot.name) }
        : { kind: 'snapshot' as const, id: snapshot.name },
    ),
    ...plan.images.map((image) => ({
      kind: 'image' as const,
      id: getChildId(image.name, ctx.datasets.images),
    })),
    ...plan.artifacts.map((artifact) => ({
      kind: 'artifact' as const,
      id: getChildId(artifact.name, ctx.datasets.artifacts),
    })),
    ...plan.sleepStages.map((key) => ({ kind: 'artifact' as const, id: key })),
    ...[
      ...new Set([
        ...plan.disks.map((disk) => getChildId(disk.name, ctx.datasets.disks)),
        ...plan.impDirs,
      ]),
    ].map((impId) => ({ kind: 'imp' as const, id: impId })),
    ...plan.memDirs.map((impId) => ({ kind: 'memory' as const, id: impId })),
    ...plan.templateDirs.map((directory) => ({
      kind: 'artifact' as const,
      id: buildLegacyTemplateKey(basename(directory)),
    })),
  ];

  const readOrphans = async (
    entries: readonly ZfsEntry[],
    plan: LeftoverPlan,
  ): Promise<OrphanStorage[]> => {
    const dirs = plan.orphanDirs.map((entry) =>
      readDirectoryOrphan(entry.kind, entry.id, entry.directory, []),
    );

    if (plan.orphans.length === 0 && plan.orphanCheckpoints.length === 0) {
      return dirs;
    }

    const listed = await ctx.zfs.listSpace(ctx.root);

    const space = new Map(listed.map((entry) => [entry.name, entry]));

    const datasetOrphans = plan.orphans.map((orphan): OrphanStorage => {
      const isDisk = orphan.name.startsWith(`${ctx.datasets.disks}/`);
      const isArtifact = orphan.name.startsWith(`${ctx.datasets.artifacts}/`);
      const parent = isDisk ? ctx.datasets.disks : ctx.datasets.images;
      const found = space.get(orphan.name);

      if (isArtifact) {
        return {
          kind: 'artifact',
          id: getChildId(orphan.name, ctx.datasets.artifacts),
          location: orphan.name,
          bytes: found?.used ?? 0,
          createdAt: found?.createdAt ?? null,
          snapshots: [],
        };
      }

      return {
        kind: isDisk ? 'imp' : 'image',
        id: getChildId(orphan.name, parent),
        location: orphan.name,
        bytes: found?.used ?? 0,
        createdAt: found?.createdAt ?? null,
        snapshots: entries
          .filter((entry) => entry.type === 'snapshot' && entry.name.startsWith(`${orphan.name}@`))
          .map((snapshot) => getSnapshotId(snapshot.name)),
      };
    });

    const checkpoints = plan.orphanCheckpoints.map((snapshot): OrphanStorage => ({
      kind: 'checkpoint',
      id: getSnapshotId(snapshot.name),
      location: snapshot.name,
      bytes: space.get(snapshot.name)?.used ?? 0,
      createdAt: space.get(snapshot.name)?.createdAt ?? null,
      snapshots: [],
    }));

    return [...datasetOrphans, ...checkpoints, ...dirs];
  };

  // Snapshots go first, because a retire renames the dataset they are on.
  const removeLeftovers = async (
    live: LiveStorage,
    options: Readonly<SweepOptions>,
  ): Promise<SweepResult> => {
    const entries = await ctx.listAll();

    const names = new Set(entries.map((entry) => entry.name));

    const plan = planLeftovers(entries, live, options.isOrphans);

    const kept = await readOrphans(entries, plan);

    // the mount table is a listing too, so it is read before the check
    const mounts = parseZfsMounts(ctx.readMounts());

    const mounted = new Set(mounts.keys());

    // unmounts from the table read before the check, so no removal reads it again
    const removeMount = async (directory: string): Promise<void> => {
      if (mounted.delete(directory)) {
        await ctx.zfs.unmount(directory);
      }
    };

    await options.beforeDrop?.();

    if (options.isDryRun) {
      return { dropped: toDropped(plan), kept };
    }

    for (const snapshot of plan.snapshots) {
      await ctx.zfs.destroyDeferred(snapshot.name);
    }

    for (const disk of plan.disks) {
      await removeMount(ctx.buildDiskDir(getChildId(disk.name, ctx.datasets.disks)));

      await ctx.removeDataset(disk.name);
    }

    for (const image of plan.images) {
      await removeMount(ctx.buildImageDir(getChildId(image.name, ctx.datasets.images)));

      if (names.has(`${image.name}@base`)) {
        await ctx.zfs.destroyDeferred(`${image.name}@base`);
      }

      await ctx.removeDataset(image.name);
    }

    for (const artifact of plan.artifacts) {
      const key = getChildId(artifact.name, ctx.datasets.artifacts);

      // the dataset's own name, so a name that reads as a legacy key is removed as it was listed
      const directory = join(buildArtifactsDir(ctx.dataDir), key);

      await removeMount(directory);

      ctx.removeMountDir(directory);

      // a stream's staging holds its received dataset as a child, and goes whole
      if (entries.some((entry) => entry.name.startsWith(`${artifact.name}/`))) {
        for (const [under, source] of mounts) {
          if (source.startsWith(`${artifact.name}/`)) {
            await removeMount(under);
          }
        }

        await ctx.zfs.destroyRecursive(artifact.name);

        continue;
      }

      if (names.has(`${artifact.name}@base`)) {
        await ctx.zfs.destroyDeferred(`${artifact.name}@base`);
      }

      await ctx.removeDataset(artifact.name);
    }

    for (const key of plan.sleepStages) {
      const parsed = parseStorageKey(key);

      invariant(parsed.kind === 'sleep-stage');

      rmSync(resolveSleepKeyDirectory(parsed, ctx.resolveSnapshotDir(parsed.impId)), {
        recursive: true,
        force: true,
      });
    }

    for (const impId of plan.impDirs) {
      const directory = buildImpPaths(ctx.dataDir, impId).directory;

      if (![...mounted].some((mount) => mount.startsWith(`${directory}/`))) {
        rmSync(directory, { recursive: true, force: true });
      }
    }

    for (const directory of plan.templateDirs) {
      rmSync(directory, { recursive: true, force: true });
    }

    for (const impId of plan.memDirs) {
      rmSync(join(ctx.dataDir, 'mem', impId), { recursive: true, force: true });
    }

    return { dropped: toDropped(plan), kept };
  };

  return { removeLeftovers };
}

function getSnapshotDataset(name: string): string {
  return name.slice(0, name.indexOf('@'));
}
