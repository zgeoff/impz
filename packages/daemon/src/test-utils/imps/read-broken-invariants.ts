import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { probeSnapshot } from '../../vm/sleep/snapshot-meta';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';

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

    if (imp.state === 'sleeping' && !probeSnapshot(paths)) {
      broken.push(`${where}: no snapshot to wake from`);
    }

    if (imp.state === 'sleeping' && ctx.fake.usedSnapshots.has(paths.snapshotDir)) {
      broken.push(`${where}: its snapshot was loaded once and no longer matches the disk`);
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
