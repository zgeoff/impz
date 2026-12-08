import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import { listImps } from '../../platform/db/list-imps';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenForks } from '../../vm/runtime/read-open-forks';
import {
  CLAIM_WAKE_KIND,
  TEMPLATE_RESTORE_KIND,
  WakeParamsSchema,
} from '../../vm/runtime/wake-params';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';
import { buildArtifactsDir, buildImpPaths } from '../../vm/storage/build-imp-paths';

interface InvariantParts {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly fake: {
    readonly alive: ReadonlySet<number>;
    readonly findPid: (vmId: string) => number | null;
    readonly readState: (pid: number) => string | undefined;
    readonly usedSnapshots: ReadonlySet<string>;
    readonly attachments: ReadonlyMap<
      string,
      { readonly netns: string | null; readonly tap: string | null }
    >;
  };
}

// The records are read raw, because a service read repairs a dead VM or a lost snapshot
// and would hide the bug. Until `livenessRan`, a running record may still name a VM that died.
export async function readBrokenInvariants(
  ctx: Readonly<InvariantParts>,
  livenessRan: boolean,
): Promise<string[]> {
  const imps = await listImps(ctx.db);
  const leases = await listSlotLeases(ctx.db);

  // an imp that an open fork makes is still creating, and the fork's operation owns it
  const openForks = await readOpenForks(ctx.db);

  const forking = new Set(openForks.map((fork) => fork.forkId));

  const broken: string[] = [];

  const owned = new Set<number>();

  const findOwnedPid = (vmId: string): number | null => ctx.fake.findPid(vmId);

  for (const imp of imps) {
    const where = `${imp.name} (${imp.state})`;

    if (imp.state === 'creating' && !forking.has(imp.id)) {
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

      // a guest that a cut sleep or fork left paused never runs again, though its imp does
      if (livenessRan && pid !== null && ctx.fake.readState(pid) === 'Paused') {
        broken.push(`${where}: its VM is paused`);
      }

      // the VM's NIC is the one of the lease that its imp holds, and of no other imp's lease
      const attached = imp.vmId === null ? undefined : ctx.fake.attachments.get(imp.vmId);
      const held = leases.find((lease) => lease.impId === imp.id);

      if (imp.vmId !== null && attached === undefined) {
        broken.push(`${where}: its VM was never attached to a tap or a namespace`);
      }

      if (attached !== undefined && held === undefined) {
        broken.push(`${where}: its VM is attached, and the imp holds no lease`);
      }

      // a guest runs only on an open lease: until its claim is done its network stays closed
      if (held !== undefined && held.state !== 'open') {
        broken.push(`${where}: its lease is ${held.state}, not open`);
      }

      if (attached !== undefined && held !== undefined) {
        const nic = pickGuestNic(held);

        if (attached.netns !== nic.netns || attached.tap !== nic.tap) {
          broken.push(`${where}: its VM is not attached to the tap and namespace of its lease`);
        }

        const other = leases.find(
          (lease) =>
            lease.impId !== imp.id &&
            attached.tap !== null &&
            attached.tap === pickGuestNic(lease).tap &&
            attached.netns === pickGuestNic(lease).netns,
        );

        if (other !== undefined) {
          broken.push(`${where}: its VM is attached to the lease of imp ${other.impId}`);
        }
      }
    }
  }

  // A lease opens only for a claim whose answer the host took. A template's claim step opens it
  // while it runs, after the claim answered and the step wrote its undo record. Only the newest
  // operation of a lease counts: a later restore reuses the lease of one that failed.
  const claims = await readNewestClaims(ctx.db);

  for (const claim of claims) {
    const params = WakeParamsSchema.parse(claim.params);
    const lease = leases.find((held) => held.leaseId === params.leaseId);

    const isAnswered = claim.steps.some(
      (step) =>
        step.name === 'claimGuest' &&
        (step.state === 'succeeded' ||
          (claim.kind === TEMPLATE_RESTORE_KIND &&
            step.state === 'running' &&
            step.undoRecord !== null)),
    );

    if (lease?.state === 'open' && claim.state !== 'succeeded' && !isAnswered) {
      const name = claim.kind === TEMPLATE_RESTORE_KIND ? 'template restore' : 'claim wake';

      broken.push(
        `imp ${params.impId}: lease ${lease.leaseId} is open, and the ${name} that wanted it is ${claim.state}`,
      );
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

async function readNewestClaims(db: ImpDatabase) {
  const newest = new Map<string, Awaited<ReturnType<typeof readOperationsOfKind>>[number]>();

  for (const kind of [CLAIM_WAKE_KIND, TEMPLATE_RESTORE_KIND]) {
    for (const operation of await readOperationsOfKind(db, kind)) {
      newest.set(`${kind} ${WakeParamsSchema.parse(operation.params).leaseId}`, operation);
    }
  }

  return [...newest.values()];
}
