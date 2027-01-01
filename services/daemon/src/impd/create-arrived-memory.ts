import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod';
import { readArtifact } from '../core/files/artifacts/read-artifact';
import type { ArtifactHolder, ArtifactService } from '../core/files/artifacts/types';
import type { Files } from '../core/files/types';
import { encodeSnapshotMeta } from '../core/life/saved-memory/snapshot-meta';
import type { SnapshotMeta } from '../core/life/saved-memory/snapshot-meta';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { ImpDatabase } from '../platform/db/open-database';
import { buildSystemDrivePath } from '../vm/storage/build-imp-paths';
import { buildStagedArtifactId } from '../vm/storage/build-staged-artifact-id';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { toStageKey } from '../vm/storage/to-stage-key';
import type { ArrivalHost, ArrivedMemory, MemoryPaths } from './assemble-moves';
import { buildArrivedMemoryName } from './build-arrived-memory-name';
import { MemoryNotesSchema } from './memory-notes-schema';

interface ArrivedMemoryDeps {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;
  readonly storage: Pick<StorageBackend, 'removeArtifact' | 'writeArtifactTree'>;

  // the keys whose files are in place before their row, which a sweep reads as live names
  readonly publishingKeys: Set<string>;
  readonly withRoom: Files['withRoom'];
  readonly buildHolder: (ticket: string) => ArtifactHolder;
}

// Stores the memory of a sleeping imp that arrives as the sleep memory that its wake reads, and its
// system drive at the path that the guest reopens
export function createArrivedMemory(
  deps: ArrivedMemoryDeps,
): Pick<ArrivalHost, 'createMemory' | 'removeCutMemory'> {
  const writeStage = async (
    stageKey: string,
    write: (files: NonNullable<MemoryPaths['files']>) => Promise<void>,
  ): Promise<void> => {
    await deps.storage.removeArtifact(stageKey);

    await deps.storage.writeArtifactTree(stageKey, (directory) =>
      write({ memory: join(directory, 'mem'), state: join(directory, 'vmstate') }),
    );
  };

  const writeMemory = async (
    memory: ArrivedMemory,
    meta: SnapshotMeta,
    write: (paths: MemoryPaths) => Promise<void>,
  ): Promise<void> => {
    const name = buildArrivedMemoryName(memory.ticket);
    const drivePath = buildSystemDrivePath(deps.dataDir, meta.systemDrive);
    const artifactID = buildStagedArtifactId('sleep', name);

    const stored = await readArtifact(deps.db, artifactID);

    if (stored !== undefined) {
      await withDrive(drivePath, memory.ticket, async (systemDrive) => {
        if (systemDrive !== null) {
          await write({ files: null, systemDrive });
        }
      });

      return;
    }

    const stageKey = toStageKey(name);

    // a commit that a restart cut leaves its files in place with no row
    await deps.storage.removeArtifact(artifactID);

    deps.publishingKeys.add(stageKey);

    try {
      await withDrive(drivePath, memory.ticket, (systemDrive) =>
        writeStage(stageKey, (files) => write({ files, systemDrive })),
      );

      await deps.artifacts.commitStaged({
        kind: 'sleep',
        origin: { impId: memory.impID },
        operationId: name,
        stageKey,
        parts: ['vmstate', 'mem'],
        meta: z.json().parse(
          encodeSnapshotMeta({
            ...meta,
            systemDrivePath: drivePath,
            written: { trigger: 'move', steps: {} },
          }),
        ),
        holder: deps.buildHolder(memory.ticket),
      });
    } finally {
      deps.publishingKeys.delete(stageKey);
    }
  };

  return {
    createMemory: async (memory, write) => {
      const notes = MemoryNotesSchema.safeParse(memory.notes);

      // the memory of a memory fork names another imp's disk
      if (!notes.success || notes.data.meta.fork !== undefined) {
        return buildRefused(
          'BAD_REQUEST',
          "the target can't read what the imp's memory was saved with",
        );
      }

      const meta = notes.data.meta;

      if (`sha256:${meta.systemDrive}` !== memory.systemDrive) {
        return buildRefused('BAD_REQUEST', "the imp's memory was saved with another system drive");
      }

      const written = await deps.withRoom(memory.roomBytes, () => writeMemory(memory, meta, write));

      return isRefused(written) ? written : null;
    },
    removeCutMemory: async (ticket) => {
      const name = buildArrivedMemoryName(ticket);
      const stageKey = toStageKey(name);
      const artifactID = buildStagedArtifactId('sleep', name);

      const stored = await readArtifact(deps.db, artifactID);

      await deps.storage.removeArtifact(stageKey);

      if (stored === undefined) {
        await deps.storage.removeArtifact(artifactID);
      }
    },
  };
}

// The drive goes in whole or not at all, because every other guest on it trusts its path. `write`
// hears null when the drive is here already.
async function withDrive(
  path: string,
  ticket: string,
  write: (drive: string | null) => Promise<void>,
): Promise<void> {
  if (existsSync(path)) {
    await write(null);

    return;
  }

  const part = `${path}.${ticket}.part`;

  await mkdir(dirname(path), { recursive: true });

  try {
    await write(part);
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}
