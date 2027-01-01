import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import type { Artifact, ArtifactService } from '../../core/files/artifacts/types';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import { encodeSnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import type { SnapshotIdentity } from '../../core/life/saved-memory/snapshot-meta';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface SleepMemoryDeps {
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;
  readonly storage: Pick<StorageBackend, 'openStage'>;
}

// A sleeping imp's memory as an earlier sleep left it, made through the artifact service as a
// sleep makes it: the files in a staged folder, then the commit under the imp's `sleep` tag.
export async function seedSleepMemory(
  deps: Readonly<SleepMemoryDeps>,
  impId: string,
  createdAt: number,
  identity: Readonly<SnapshotIdentity>,
): Promise<Artifact> {
  const operationId = Bun.randomUUIDv7();
  const stageKey = buildSleepStageKey(impId, operationId);

  const stage = await deps.storage.openStage(stageKey);

  writeFileSync(join(stage, 'vmstate'), 'vmstate');
  writeFileSync(join(stage, 'mem'), 'mem');

  return deps.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId },
    operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: z
      .json()
      .parse(encodeSnapshotMeta({ ...identity, createdAt, memoryMib: 2048, ramMib: 300 })),
    tag: buildSleepTag(impId),
  });
}
