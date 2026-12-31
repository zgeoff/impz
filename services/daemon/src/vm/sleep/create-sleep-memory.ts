import { existsSync } from 'node:fs';
import { toTagged } from '@zgeoff/std';
import type { DiskOperations } from '../../core/drivers/disk/types';
import type { FilesID } from '../../core/tables/types';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readArtifact } from '../storage/artifacts/read-artifact';
import { readHeldArtifacts } from '../storage/artifacts/read-held-artifacts';
import type { Artifact, ArtifactService } from '../storage/artifacts/types';
import type { StorageBackend } from '../storage/storage-backend';
import { buildSleepTag } from './build-sleep-tag';
import { SnapshotMetaSchema } from './snapshot-meta';
import type { SnapshotMeta } from './snapshot-meta';
import type { SleepMemory, SleepMemoryRecord } from './types';

interface SleepMemoryDeps {
  readonly disk: Pick<DiskOperations, 'isMemoryUsed' | 'markMemoryUsed' | 'clearMemoryMark'>;
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'holdArtifact' | 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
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

  // the boot template that the imp's restored guest maps
  const releaseTemplates = async (impId: string, keptID?: string): Promise<void> => {
    const templates = await readHeldArtifacts(deps.db, `imp:${impId}`, 'boot-template');

    for (const held of templates.filter((template) => template.id !== keptID)) {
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

    restore: async (impId, artifactId) => {
      const artifact = await readArtifact(deps.db, artifactId);

      // before the tag, so a crash between the two never leaves the tag on memory that reads as used
      if (artifact !== undefined) {
        await deps.disk.clearMemoryMark(toTagged<FilesID>(artifact.storageKey));
      }

      const tagged = await deps.artifacts.holdArtifact(artifactId, {
        tag: buildSleepTag(impId),
      });

      if (tagged.kind === 'refused') {
        throw new Error(`the sleep memory of ${impId} is gone: ${tagged.refusal.code}`);
      }
    },

    release,

    releaseTemplates: (impId) => releaseTemplates(impId),

    drop: async (impId, keptTemplateID) => {
      const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));
      const record = await read(impId);

      // retention removes the files later, and until then a restored database can have the tag back
      if (record !== null) {
        const files = toTagged<FilesID>(record.artifact.storageKey);

        if (!(await deps.disk.isMemoryUsed(files))) {
          await deps.disk.markMemoryUsed(files);
        }
      }

      if (tagged !== undefined) {
        await deps.artifacts.releaseArtifact(tagged.id, { tag: buildSleepTag(impId) });
      }

      await release(impId);
      await releaseTemplates(impId, keptTemplateID);
    },
  };
}
