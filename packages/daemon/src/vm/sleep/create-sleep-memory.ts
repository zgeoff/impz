import { existsSync } from 'node:fs';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readHeldArtifacts } from '../storage/artifacts/read-held-artifacts';
import type { Artifact, ArtifactService, Tag } from '../storage/artifacts/types';
import type { StorageBackend } from '../storage/storage-backend';
import { SnapshotMetaSchema } from './snapshot-meta';
import type { SnapshotMeta } from './snapshot-meta';

// The memory that an imp sleeps on, or that its running guest woke from
export interface SleepMemoryRecord {
  readonly artifact: Artifact;

  // the identity, sessions and services that the sleep recorded
  readonly meta: SnapshotMeta;
  readonly vmstate: string;
  readonly memFile: string;
}

export interface SleepMemory {
  // the memory under the imp's `sleep` tag, or null when it has none whole
  readonly read: (impId: string) => Promise<SleepMemoryRecord | null>;
  readonly readMeta: (impId: string) => Promise<SnapshotMeta | null>;

  // the memory that a wake loads or has loaded: under the tag until a guest resumes from it, and
  // after that the one that the wake holds
  readonly readLoaded: (impId: string) => Promise<SleepMemoryRecord | null>;

  // The memory that the imp's running guest woke from, which a sleep builds its diff on, or null
  // for an imp that booted cold.
  readonly readBase: (impId: string) => Promise<SleepMemoryRecord | null>;

  // keeps the memory for the imp's wake, so retention never takes it while the guest runs on it
  readonly hold: (impId: string, record: SleepMemoryRecord) => Promise<void>;

  // Takes the `sleep` tag off the memory that a guest resumed from, so no wake loads it again. The
  // hold stays, as the guest's base.
  readonly spend: (impId: string, artifactId: string) => Promise<void>;

  // lets go of every hold the imp has on a sleep, so retention takes what no tag names
  readonly release: (impId: string) => Promise<void>;

  // the imp has no memory: no tag and no hold, whatever state it was in
  readonly drop: (impId: string) => Promise<void>;
}

interface SleepMemoryDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'holdArtifact' | 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
}

export function buildSleepTag(impId: string): Tag {
  return { scope: { imp: impId }, name: 'sleep' };
}

export function createSleepMemory(deps: Readonly<SleepMemoryDeps>): SleepMemory {
  const readRecord = async (artifact: Artifact): Promise<SleepMemoryRecord | null> => {
    const parsed = SnapshotMetaSchema.safeParse(artifact.meta);

    if (!parsed.success) {
      return null;
    }

    const vmstate = await deps.storage.openPart(artifact.storageKey, 'vmstate');
    const memFile = await deps.storage.openPart(artifact.storageKey, 'mem');

    if (!existsSync(vmstate) || !existsSync(memFile)) {
      return null;
    }

    return { artifact, meta: parsed.data, vmstate, memFile };
  };

  const read = async (impId: string): Promise<SleepMemoryRecord | null> => {
    const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));

    return tagged === undefined ? null : readRecord(tagged);
  };

  const release = async (impId: string): Promise<void> => {
    for (const held of await readHeldArtifacts(deps.db, `imp:${impId}`, 'sleep')) {
      await deps.artifacts.releaseArtifact(held.id, { holder: `imp:${impId}` });
    }
  };

  const readBase = async (impId: string): Promise<SleepMemoryRecord | null> => {
    const holds = await readHeldArtifacts(deps.db, `imp:${impId}`, 'sleep');

    const held = holds.at(-1);

    return held === undefined ? null : readRecord(held);
  };

  const readLoaded = async (impId: string): Promise<SleepMemoryRecord | null> => {
    const tagged = await read(impId);

    return tagged ?? readBase(impId);
  };

  const readMeta = async (impId: string): Promise<SnapshotMeta | null> => {
    const tagged = await read(impId);

    return tagged?.meta ?? null;
  };

  return {
    read,
    readLoaded,
    readMeta,

    readBase,

    hold: async (impId, record) => {
      const held = await deps.artifacts.holdArtifact(record.artifact.id, {
        holder: `imp:${impId}`,
      });

      if (held.kind === 'refused') {
        throw new Error(`the sleep memory of ${impId} is gone: ${held.refusal.code}`);
      }
    },

    spend: async (impId, artifactId) => {
      await deps.artifacts.releaseArtifact(artifactId, { tag: buildSleepTag(impId) });
    },

    release,

    drop: async (impId) => {
      const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));

      if (tagged !== undefined) {
        await deps.artifacts.releaseArtifact(tagged.id, { tag: buildSleepTag(impId) });
      }

      await release(impId);
    },
  };
}
