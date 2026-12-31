import { readOpenOperations } from '@impz/durable';
import type { DurableQueries, Operation } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { CAPTURE_KIND } from '../../../platform/db/read-open-captures';
import { REMOVE_KIND, readOpenRemovals } from '../../../platform/db/read-open-removals';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { GroupIndex, GroupRecord } from '../../../vm/runtime';
import { BOOT_KIND, BootChildSchema, RESTORE_BOOT_KIND } from '../../../vm/runtime/boot-params';
import { parseCapturedMemory } from '../../../vm/runtime/memory-capture-params';
import { FORCED_SLEEP_KIND, SLEEP_KIND } from '../../../vm/runtime/sleep-params';
import { CLAIM_WAKE_KIND, TEMPLATE_RESTORE_KIND, WAKE_KIND } from '../../../vm/runtime/wake-params';

const RemovedVms = z.object({ vmIds: z.array(z.string()) });
const HeldParamsSchema = z.object({ vmId: z.string() });

// The VM IDs that an open operation holds in its params. An operation that is undoing is open, so a
// group that an undo still owns stays out of every sweep.
export async function readHeldVmIds(db: DurableQueries): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db);

  const ids = new Set<string>();

  for (const operation of open) {
    for (const step of operation.steps) {
      const child = BootChildSchema.safeParse(step.undoRecord);

      if (
        child.success &&
        step.undoneAt === null &&
        (operation.ending !== null || step.state !== 'succeeded')
      ) {
        ids.add(child.data.record.vmId);
      }
    }

    if (operation.kind === REMOVE_KIND) {
      for (const id of RemovedVms.safeParse(operation.params).data?.vmIds ?? []) {
        ids.add(id);
      }
    }

    const held = HeldParamsSchema.safeParse(operation.params);

    if (held.success) {
      ids.add(held.data.vmId);
    }

    const captured = findCapturedGuest(operation);

    if (captured !== undefined) {
      ids.add(captured.vmId);
    }
  }

  return ids;
}

// An abandoned restore can leave a live guest that the imp row never named.
// Charge the VM that still owns the disk, even after its parent stopped running.
export async function readRemovalVms(
  db: ImpDatabase,
  groups: Pick<GroupIndex, 'list'>,
  probeDiskFree: (id: string) => boolean,
) {
  const removals = await readOpenRemovals(db);

  const live = new Map<
    string,
    {
      handle: VmHandle;
      hugePages: '2M' | 'None' | 'Transparent' | null;
      record: GroupRecord | null;
      isSurvivor: boolean;
    }[]
  >();

  const records = removals.length === 0 ? [] : groups.list();

  for (const removal of removals) {
    const id = removal.targetId;
    const params = RemovedVms.safeParse(removal.params).data;

    if (id === null || !params) {
      continue;
    }

    const guests = [];

    // A negative liveness probe cannot distinguish an unreadable owner from a dead VM.
    // Charge the current group (including a new adoption ID) until stop or proven absence.
    const stop = removal.steps.find((step) => step.name === 'stop');

    if (stop?.state === 'succeeded') {
      live.set(id, []);
      continue;
    }

    const current = records.filter((record) => record.impId === id);

    const candidates = new Map<string, GroupRecord | null>(
      current.map((record) => [record.vmId, record]),
    );

    if (current.length === 0) {
      try {
        if (probeDiskFree(id)) {
          live.set(id, []);
          continue;
        }
      } catch {
        // An incomplete scan cannot release the charge.
      }

      for (const saved of params.vmIds) {
        candidates.set(saved, null);
      }
    }

    const isSurvivor = (stop?.startedAt ?? null) !== null;

    for (const [vmId, record] of candidates) {
      const handle = buildFirecrackerHandle(vmId);

      const saved = await readVmLaunch(db, id, vmId);

      // A pruned child cannot prove the VM used ordinary pages.
      const hugePages = saved === undefined ? ('2M' as const) : saved.hugePages;

      guests.push({ handle, hugePages, record, isSurvivor });
    }

    live.set(id, guests);
  }

  return live;
}

const VmOwner = z.object({
  impId: z.string(),
  vmId: z.string(),
});

const Launch = VmOwner.extend({
  hugePages: z.enum(['2M', 'None', 'Transparent']).nullable(),
});

export async function readVmLaunch(db: ImpDatabase, id: string, vmId: string) {
  const launch = await db
    .selectFrom('operations')
    .select('params')
    .where('target_id', '=', id)
    .where('kind', 'in', [
      BOOT_KIND,
      RESTORE_BOOT_KIND,
      TEMPLATE_RESTORE_KIND,
      WAKE_KIND,
      CLAIM_WAKE_KIND,
    ])
    .where((eb) => eb(eb.fn<string>('json_extract', ['params', eb.val('$.vmId')]), '=', vmId))
    .executeTakeFirst();

  const saved = launch && Launch.safeParse(JSON.parse(launch.params)).data;

  return saved?.impId === id && saved.vmId === vmId ? saved : undefined;
}

export async function readVmHolds(db: DurableQueries) {
  const held = new Map<string, { impID: string; undo: boolean }>();

  const open = await readOpenOperations(db);

  for (const work of open) {
    const impID = work.targetId;

    if (impID === null || work.kind === REMOVE_KIND) {
      continue;
    }

    const undo = work.ending !== null;
    const owner = pickVmOwner(work, impID, undo);

    if (owner !== undefined) {
      held.set(owner.vmId, {
        impID: owner.impId,
        undo: undo || held.get(owner.vmId)?.undo === true,
      });
    }

    for (const step of work.steps) {
      const child = BootChildSchema.safeParse(step.undoRecord).data;

      if (child && step.undoneAt === null && (undo || step.state !== 'succeeded')) {
        const vmID = child.record.vmId;

        held.set(vmID, { impID, undo: undo || held.get(vmID)?.undo === true });
      }
    }
  }

  return held;
}

type HeldWork = Pick<Operation, 'kind' | 'params'>;

function pickVmOwner(work: HeldWork, targetID: string, undo: boolean) {
  const isSleep = work.kind === SLEEP_KIND || work.kind === FORCED_SLEEP_KIND;

  const owner = undo
    ? (findCapturedGuest(work) ??
      (isSleep ? VmOwner.safeParse(work.params).data : Launch.safeParse(work.params).data))
    : Launch.safeParse(work.params).data;

  return owner?.impId === targetID ? owner : undefined;
}

function findCapturedGuest(work: HeldWork): z.infer<typeof VmOwner> | undefined {
  return work.kind === CAPTURE_KIND ? parseCapturedMemory(work.params) : undefined;
}
