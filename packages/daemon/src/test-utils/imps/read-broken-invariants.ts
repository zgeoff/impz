import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';
import { buildArtifactsDir, buildImpPaths } from '../../vm/storage/build-imp-paths';

interface InvariantParts {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly fake: {
    readonly alive: ReadonlySet<number>;
    readonly findPid: (vmId: string) => number | null;
    readonly usedSnapshots: ReadonlySet<string>;
  };
}

// The records are read raw, because a service read repairs a dead VM or a lost snapshot
// and would hide the bug. Until `livenessRan`, a running record may still name a VM that died.
export async function readBrokenInvariants(
  ctx: Readonly<InvariantParts>,
  livenessRan: boolean,
): Promise<string[]> {
  const imps = await listImps(ctx.db);

  const broken: string[] = [];

  const owned = new Set<number>();

  const findOwnedPid = (vmId: string): number | null => ctx.fake.findPid(vmId);

  for (const imp of imps) {
    const where = `${imp.name} (${imp.state})`;

    if (imp.state === 'creating') {
      broken.push(`${where}: still creating`);
    }

    // an error record keeps the ID of a VM that would not stop, to retry
    if (imp.state === 'error' && imp.vmId !== null) {
      const pid = findOwnedPid(imp.vmId);

      if (pid !== null) {
        owned.add(pid);
      }
    } else if (imp.state !== 'running' && imp.vmId !== null) {
      broken.push(`${where}: keeps VM ${imp.vmId}`);
    }

    const paths = buildImpPaths(ctx.dataDir, imp.id);

    const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

    if (imp.state === 'sleeping' && tagged === undefined) {
      broken.push(`${where}: no snapshot to wake from`);
    }

    // a sleeping imp's tag must name files that a wake can load
    if (imp.state === 'sleeping' && tagged !== undefined) {
      const directory = buildMemoryDir(ctx.dataDir, imp.id, tagged.storageKey);

      for (const part of ['vmstate', 'mem']) {
        if (!existsSync(join(directory, part))) {
          broken.push(`${where}: its sleep tag names an artifact with no ${part} file`);
        }
      }
    }

    // a guest that resumed from a memory has run and may have written the disk, so the memory
    // must have lost its tag
    if (
      tagged !== undefined &&
      ctx.fake.usedSnapshots.has(buildMemoryDir(ctx.dataDir, imp.id, tagged.storageKey))
    ) {
      broken.push(`${where}: its snapshot was loaded once and still holds its sleep tag`);
    }

    // a sleep's staging folder lives only as long as its operation
    const stages = existsSync(paths.snapshotDir)
      ? readdirSync(paths.snapshotDir).filter((name) => name.startsWith('new-'))
      : [];

    if (stages.length > 0) {
      broken.push(`${where}: left staging ${stages.join(', ')}`);
    }

    if (imp.state === 'running') {
      const pid = imp.vmId === null ? null : findOwnedPid(imp.vmId);

      if (imp.vmId === null) {
        broken.push(`${where}: no VM`);
      } else if (livenessRan && (pid === null || !ctx.fake.alive.has(pid))) {
        broken.push(`${where}: its VM is dead`);
      } else if (pid !== null && owned.has(pid)) {
        broken.push(`${where}: shares VM ${imp.vmId}`);
      } else if (pid !== null) {
        owned.add(pid);
      }
    }
  }

  for (const pid of ctx.fake.alive) {
    if (!owned.has(pid)) {
      broken.push(`VM ${String(pid)} runs for no running imp`);
    }
  }

  return broken;
}

// where the files of a sleep artifact lie: its own folder, or the imp's snapshot folder for a key
// that names the imp's old layout
function buildMemoryDir(dataDir: string, impId: string, storageKey: string): string {
  return storageKey.includes('/')
    ? buildImpPaths(dataDir, impId).snapshotDir
    : join(buildArtifactsDir(dataDir), storageKey);
}
