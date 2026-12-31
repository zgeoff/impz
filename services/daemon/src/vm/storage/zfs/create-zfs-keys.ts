import { join } from 'node:path';
import { buildArtifactsDir, buildImagePaths, toDigestHex } from '../build-imp-paths';
import { parseStorageKey } from '../parse-storage-key';
import { resolveSleepKeyDirectory } from '../resolve-sleep-key-directory';
import { resolveTemplateKeyDirectory } from '../resolve-template-key-directory';
import { buildSpentBaseName } from './build-spent-base-name';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';
import { getCheckpointSnapshot } from './zfs-commands';

interface ZfsKeysContext {
  readonly zfs: ZfsCommands;
  readonly dataDir: string;
  readonly datasets: { readonly images: string; readonly artifacts: string };
  readonly listAll: () => Promise<ZfsEntry[]>;

  // the folder of an imp's snapshot, which a sleep's key names
  readonly resolveSnapshotDir: (impId: string) => string;
}

const BASE_SNAPSHOT = 'base';

export interface ZfsKeys {
  readonly buildImageName: (digest: string) => string;
  readonly buildImageDir: (digest: string) => string;

  // the dataset and the folder of a new artifact
  readonly buildArtifactName: (key: string) => string;
  readonly buildArtifactDir: (key: string) => string;

  // the folder that an artifact's files are mounted at, which a migrated checkpoint has none of
  readonly resolveKeyDirectory: (key: string) => string;

  // The snapshot to clone from, `@base` of an image or of a new artifact, made when it has none yet.
  // The caller holds the serial lane.
  readonly readOrigin: (key: string) => Promise<string>;

  // the same snapshot from a listing, for a caller that made it with `ensureBases`
  readonly resolveSnapshot: (entries: readonly ZfsEntry[], key: string) => string;
  readonly ensureBases: (keys: readonly string[]) => Promise<void>;
}

// A key that a migrated artifact carries names a dataset or a snapshot where today's layout keeps
// it. A new artifact's key is the name of its own dataset under `artifacts`.
export function createZfsKeys(ctx: ZfsKeysContext): ZfsKeys {
  const buildImageName = (digest: string) => `${ctx.datasets.images}/${toDigestHex(digest)}`;

  const buildArtifactName = (key: string): string => {
    const parsed = parseStorageKey(key);

    if (parsed.kind !== 'artifact') {
      throw new Error(`zfs: ${JSON.stringify(key)} is not the key of a new artifact`);
    }

    return `${ctx.datasets.artifacts}/${parsed.key}`;
  };

  const buildArtifactDir = (key: string): string =>
    join(
      buildArtifactsDir(ctx.dataDir),
      buildArtifactName(key).slice(ctx.datasets.artifacts.length + 1),
    );

  const buildBaseName = (key: string): string => {
    const parsed = parseStorageKey(key);

    if (parsed.kind === 'legacy-image') {
      return `${buildImageName(parsed.digest)}@${BASE_SNAPSHOT}`;
    }

    return `${buildArtifactName(key)}@${BASE_SNAPSHOT}`;
  };

  const ensureBase = async (key: string, entries: readonly ZfsEntry[]): Promise<void> => {
    const base = buildBaseName(key);
    const found = entries.find((entry) => entry.name === base);

    if (found?.deferDestroy === false) {
      return;
    }

    // only a removal marks a `@base`, so a marked one came here with a promote and holds the files
    // of what was removed
    if (found !== undefined) {
      await ctx.zfs.rename(base, buildSpentBaseName(found));
    }

    await ctx.zfs.snapshot(base);
  };

  return {
    buildImageName,
    buildImageDir: (digest) => buildImagePaths(ctx.dataDir, digest).directory,
    buildArtifactName,
    buildArtifactDir,

    resolveKeyDirectory: (key) => {
      const parsed = parseStorageKey(key);

      if (parsed.kind === 'legacy-image') {
        return buildImagePaths(ctx.dataDir, parsed.digest).directory;
      }

      if (parsed.kind === 'legacy-checkpoint') {
        throw new Error(`zfs: ${key} is a snapshot, which has no folder`);
      }

      if (parsed.kind === 'legacy-sleep' || parsed.kind === 'sleep-stage') {
        return resolveSleepKeyDirectory(parsed, ctx.resolveSnapshotDir(parsed.impId));
      }

      if (parsed.kind === 'legacy-template' || parsed.kind === 'template-stage') {
        return resolveTemplateKeyDirectory(ctx.dataDir, parsed);
      }

      return buildArtifactDir(key);
    },

    readOrigin: async (key) => {
      const parsed = parseStorageKey(key);

      // a restore or a promote moves a migrated checkpoint's snapshot to any dataset
      if (parsed.kind === 'legacy-checkpoint') {
        const entries = await ctx.listAll();

        return getCheckpointSnapshot(entries, parsed.checkpointId);
      }

      const base = buildBaseName(key);

      const entries = await ctx.zfs.listIfPresent(base.slice(0, -`@${BASE_SNAPSHOT}`.length));

      await ensureBase(key, entries);

      return base;
    },

    resolveSnapshot: (entries, key) => {
      const parsed = parseStorageKey(key);

      return parsed.kind === 'legacy-checkpoint'
        ? getCheckpointSnapshot(entries, parsed.checkpointId)
        : buildBaseName(key);
    },

    ensureBases: async (keys) => {
      const entries = await ctx.listAll();

      // a key is named once, and one whose files a removal took since the caller read it has no
      // dataset to snapshot
      for (const key of new Set(keys)) {
        const kind = parseStorageKey(key).kind;

        if (
          kind === 'legacy-checkpoint' ||
          kind === 'legacy-sleep' ||
          kind === 'sleep-stage' ||
          kind === 'legacy-template' ||
          kind === 'template-stage'
        ) {
          continue;
        }

        const dataset = buildBaseName(key).slice(0, -`@${BASE_SNAPSHOT}`.length);

        if (entries.some((entry) => entry.name === dataset)) {
          await ensureBase(key, entries);
        }
      }
    },
  };
}
