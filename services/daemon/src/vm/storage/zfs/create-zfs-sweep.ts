import { existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import invariant from 'tiny-invariant';
import { buildArtifactsDir, buildImpPaths, buildImpsDir, toDigestHex } from '../build-imp-paths';
import { buildLegacyTemplateKey } from '../build-legacy-template-key';
import { collectArtifactLeftovers } from '../collect-artifact-leftovers';
import { collectSleepStageLeftovers } from '../collect-sleep-stage-leftovers';
import { listEntries } from '../list-entries';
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

  // the snapshots that work in progress made to clone or send a disk
  readonly heldSnapshots: ReadonlySet<string>;

  // Work can start to use a dataset that a sweep listed, such as the disk that a cut move left. It
  // mounts the dataset first, and every mount adds its name to each set here.
  readonly sweepMounts: Set<Set<string>>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly readMounts: () => string;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly buildDiskDir: (impId: string) => string;
  readonly buildImageDir: (digest: string) => string;
  readonly removeMountDir: (directory: string) => void;
  readonly resolveSnapshotDir: (impId: string) => string;
}

type RunLane = <T>(task: () => Promise<T>) => Promise<T>;

const FORK_SNAPSHOT = /@fork-[^@]+$/u;
const BACKUP_SNAPSHOT = /@bk-[^@]+$/u;
const MOVE_SNAPSHOT = /@mv-[^@]+$/u;

interface OrphanDir {
  readonly kind: 'imp' | 'memory' | 'artifact';
  readonly id: string;
  readonly directory: string;
}

interface StorageListing {
  readonly entries: readonly ZfsEntry[];
  readonly impIds: readonly string[];
  readonly memIds: readonly string[];

  // what the snapshot folder of each imp holds
  readonly snapshots: ReadonlyMap<string, readonly string[]>;
}

interface LeftoverPlan {
  readonly snapshots: readonly ZfsEntry[];
  readonly disks: readonly ZfsEntry[];
  readonly images: readonly ZfsEntry[];
  readonly artifacts: readonly ZfsEntry[];

  // the keys of the staging folders of sleeps that ended, in the snapshot folders of their imps
  readonly sleepStages: readonly string[];
  readonly impDirs: readonly string[];

  // the folders of imps with a disk still mounted inside, which go with that disk
  readonly mountedImpDirs: readonly string[];

  // the folders of boot templates that an older impd built, which no row names
  readonly templateDirs: readonly string[];
  readonly memDirs: readonly string[];
  readonly orphans: readonly ZfsEntry[];
  readonly orphanCheckpoints: readonly ZfsEntry[];
  readonly orphanDirs: readonly OrphanDir[];
}

export function createZfsSweep(ctx: ZfsSweepContext) {
  const memDir = join(ctx.dataDir, 'mem');

  const readListing = async (): Promise<StorageListing> => {
    const memIds = listEntries(memDir);

    return {
      entries: await ctx.listAll(),
      impIds: listEntries(buildImpsDir(ctx.dataDir)),
      memIds,
      snapshots: new Map(
        memIds.map((impId) => [impId, listEntries(ctx.resolveSnapshotDir(impId))]),
      ),
    };
  };

  const planLeftovers = (
    listing: StorageListing,
    live: LiveStorage,
    isOrphans: boolean,
  ): LeftoverPlan => {
    const entries = listing.entries;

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
      new Map([...listing.snapshots].filter(([impId]) => live.impIds.has(impId))),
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
      if (ctx.heldSnapshots.has(snapshot.name)) {
        return false;
      }

      if (isOnOrphan(snapshot)) {
        return isOrphans && !snapshot.name.endsWith('@base') && !isLiveCheckpoint(snapshot);
      }

      return (
        FORK_SNAPSHOT.test(snapshot.name) ||
        BACKUP_SNAPSHOT.test(snapshot.name) ||
        MOVE_SNAPSHOT.test(snapshot.name) ||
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

    const readUnknownDirs = (
      kind: OrphanDir['kind'],
      parent: string,
      ids: readonly string[],
    ): OrphanDir[] =>
      ids
        .filter((id) => !live.impIds.has(id) && !keptImpIds.has(id))
        .map((id) => ({ kind, id, directory: join(parent, id) }))
        .filter((entry) => existsSync(entry.directory));

    const unknownDirs = [
      ...readUnknownDirs('imp', buildImpsDir(ctx.dataDir), listing.impIds),
      ...readUnknownDirs('memory', memDir, listing.memIds),
    ];

    const unknownTemplates: OrphanDir[] = readTemplateLeftovers(ctx.dataDir, live);
    const probeDirDropped = (entry: OrphanDir) => isOrphans || !probeHoldingFiles(entry.directory);
    const droppedDirs = unknownDirs.filter((entry) => probeDirDropped(entry));
    const droppedImpDirs = droppedDirs.filter((entry) => entry.kind === 'imp');
    const mounted = [...parseZfsMounts(ctx.readMounts()).keys()];

    const isMounted = (entry: OrphanDir) =>
      mounted.some((mount) => mount.startsWith(`${entry.directory}/`));

    return {
      snapshots,
      disks: isOrphans ? unknownDisks : [],
      images: isOrphans ? unknownImages : [],
      artifacts: isOrphans ? [...stagedArtifacts, ...unknownArtifacts] : stagedArtifacts,
      sleepStages,
      impDirs: droppedImpDirs.filter((entry) => !isMounted(entry)).map((entry) => entry.id),
      mountedImpDirs: droppedImpDirs.filter((entry) => isMounted(entry)).map((entry) => entry.id),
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
    if (plan.orphans.length === 0 && plan.orphanCheckpoints.length === 0) {
      return [];
    }

    const listed = await ctx.zfs.listSpace(ctx.root);

    const space = new Map(listed.map((entry) => [entry.name, entry]));

    const orphans = plan.orphans.filter((orphan) => space.has(orphan.name));
    const orphanCheckpoints = plan.orphanCheckpoints.filter((entry) => space.has(entry.name));

    const datasetOrphans = orphans.map((orphan): OrphanStorage => {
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

    const checkpoints = orphanCheckpoints.map((snapshot): OrphanStorage => ({
      kind: 'checkpoint',
      id: getSnapshotId(snapshot.name),
      location: snapshot.name,
      bytes: space.get(snapshot.name)?.used ?? 0,
      createdAt: space.get(snapshot.name)?.createdAt ?? null,
      snapshots: [],
    }));

    return [...datasetOrphans, ...checkpoints];
  };

  // A transaction can hold impd's one database connection while it waits for the ZFS lane, so the
  // sweep reads the live names outside the lane. Nothing awaits between that read and the removal of
  // the folders, so no work can start to use one.
  const removeLeftovers = async (
    runLane: RunLane,
    readLive: () => Promise<LiveStorage>,
    options: Readonly<SweepOptions>,
  ): Promise<SweepResult> => {
    const mountedNames = new Set<string>();

    ctx.sweepMounts.add(mountedNames);

    try {
      const listing = await runLane(readListing);
      const live = await readLive();

      const plan = planLeftovers(listing, live, options.isOrphans);

      const keptDirs = plan.orphanDirs.map((entry) =>
        readDirectoryOrphan(entry.kind, entry.id, entry.directory, []),
      );

      if (!options.isDryRun) {
        removeFolders(plan);
      }

      const kept = await runLane(() => readOrphans(listing.entries, plan));

      const gone = options.isDryRun
        ? await runLane(ctx.listAll)
        : await removeDatasets(runLane, plan, mountedNames);

      return { dropped: toDropped(pickPresent(plan, gone)), kept: [...kept, ...keptDirs] };
    } finally {
      ctx.sweepMounts.delete(mountedNames);
    }
  };

  // Each dataset takes the lane on its own, so other work never waits for a whole sweep. Returns
  // what it removed. Snapshots go first, because a retire renames the dataset they are on.
  const removeDatasets = async (
    runLane: RunLane,
    plan: LeftoverPlan,
    mountedNames: ReadonlySet<string>,
  ): Promise<ZfsEntry[]> => {
    const gone: ZfsEntry[] = [];

    const removeEach = async (
      entries: readonly ZfsEntry[],
      remove: (entry: ZfsEntry, tree: readonly ZfsEntry[]) => Promise<void>,
    ): Promise<void> => {
      for (const entry of entries) {
        await runLane(async () => {
          const tree = await ctx.zfs.listIfPresent(entry.name);

          if (!mountedNames.has(entry.name) && tree.some((found) => isSameEntry(found, entry))) {
            await remove(entry, tree);

            gone.push(entry);
          }
        });
      }
    };

    await removeEach(plan.snapshots, (snapshot) => ctx.zfs.destroyDeferred(snapshot.name));
    await removeEach(plan.disks, removeDisk);
    await removeEach(plan.images, removeImage);
    await removeEach(plan.artifacts, removeArtifact);

    return gone;
  };

  const removeMount = async (directory: string): Promise<void> => {
    if (parseZfsMounts(ctx.readMounts()).has(directory)) {
      await ctx.zfs.unmount(directory);
    }
  };

  const removeBase = async (dataset: string, tree: readonly ZfsEntry[]): Promise<void> => {
    if (tree.some((entry) => entry.name === `${dataset}@base`)) {
      await ctx.zfs.destroyDeferred(`${dataset}@base`);
    }
  };

  const removeDisk = async (disk: ZfsEntry): Promise<void> => {
    const impId = getChildId(disk.name, ctx.datasets.disks);
    const directory = ctx.buildDiskDir(impId);

    await removeMount(directory);

    await ctx.removeDataset(disk.name);

    // the rest of the folder went before, so what is in it now belongs to newer work
    for (const folder of [directory, buildImpPaths(ctx.dataDir, impId).directory]) {
      if (listEntries(folder).length === 0) {
        ctx.removeMountDir(folder);
      }
    }
  };

  const removeImage = async (image: ZfsEntry, tree: readonly ZfsEntry[]): Promise<void> => {
    await removeMount(ctx.buildImageDir(getChildId(image.name, ctx.datasets.images)));
    await removeBase(image.name, tree);

    await ctx.removeDataset(image.name);
  };

  const removeArtifact = async (artifact: ZfsEntry, tree: readonly ZfsEntry[]): Promise<void> => {
    const key = getChildId(artifact.name, ctx.datasets.artifacts);

    // the dataset's own name, so a name that reads as a legacy key is removed as it was listed
    const directory = join(buildArtifactsDir(ctx.dataDir), key);

    await removeMount(directory);

    ctx.removeMountDir(directory);

    // an older release left the dataset of a `zfs recv` as a child of its staging, which goes whole
    if (tree.some((entry) => entry.name.startsWith(`${artifact.name}/`))) {
      for (const [under, source] of parseZfsMounts(ctx.readMounts())) {
        if (source.startsWith(`${artifact.name}/`)) {
          await ctx.zfs.unmount(under);
        }
      }

      await ctx.zfs.destroyRecursive(artifact.name);

      return;
    }

    await removeBase(artifact.name, tree);

    await ctx.removeDataset(artifact.name);
  };

  const removeFolders = (plan: LeftoverPlan): void => {
    const mounted = [...parseZfsMounts(ctx.readMounts()).keys()];

    for (const key of plan.sleepStages) {
      const parsed = parseStorageKey(key);

      invariant(parsed.kind === 'sleep-stage');

      rmSync(resolveSleepKeyDirectory(parsed, ctx.resolveSnapshotDir(parsed.impId)), {
        recursive: true,
        force: true,
      });
    }

    for (const impId of plan.impDirs) {
      rmSync(buildImpPaths(ctx.dataDir, impId).directory, { recursive: true, force: true });
    }

    for (const impId of plan.mountedImpDirs) {
      const directory = buildImpPaths(ctx.dataDir, impId).directory;

      for (const name of listEntries(directory)) {
        const path = join(directory, name);

        if (!mounted.some((mount) => mount === path || mount.startsWith(`${path}/`))) {
          rmSync(path, { recursive: true, force: true });
        }
      }
    }

    for (const directory of plan.templateDirs) {
      rmSync(directory, { recursive: true, force: true });
    }

    for (const impId of plan.memDirs) {
      rmSync(join(memDir, impId), { recursive: true, force: true });
    }
  };

  return { removeLeftovers };
}

function getSnapshotDataset(name: string): string {
  return name.slice(0, name.indexOf('@'));
}

// the plan with only the datasets and snapshots that are among the entries
function pickPresent(plan: Readonly<LeftoverPlan>, entries: readonly ZfsEntry[]): LeftoverPlan {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));

  const isPresent = (listed: ZfsEntry) => {
    const found = byName.get(listed.name);

    return found !== undefined && isSameEntry(found, listed);
  };

  return {
    ...plan,
    snapshots: plan.snapshots.filter((entry) => isPresent(entry)),
    disks: plan.disks.filter((entry) => isPresent(entry)),
    images: plan.images.filter((entry) => isPresent(entry)),
    artifacts: plan.artifacts.filter((entry) => isPresent(entry)),
  };
}

// Other work can remove what the sweep listed, and make a new one under the same name. A snapshot
// that is marked goes with its last clone.
function isSameEntry(found: ZfsEntry, listed: ZfsEntry): boolean {
  return found.name === listed.name && found.guid === listed.guid && !found.deferDestroy;
}
