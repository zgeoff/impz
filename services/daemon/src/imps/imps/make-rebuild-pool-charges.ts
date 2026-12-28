import { readOpenOperations, readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import {
  BOOT_KIND,
  BootChildSchema,
  BootParamsSchema,
  RESTORE_BOOT_KIND,
} from '../../vm/runtime/boot-params';
import type { MemoryHotplug } from '../../vm/runtime/vm-runtime';
import {
  CLAIM_WAKE_KIND,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
  WakeParamsSchema,
} from '../../vm/runtime/wake-params';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { findImpHandle } from './find-imp-handle';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';

// Charges each elastic pool guest again, which an impd that restarted no longer knows: a running one
// what it reports, and one whose VM outlived its stop its maximum. A guest that cannot be read counts its maximum until the memory controller reads it,
// and holds up neither the others nor the start.
export function makeRebuildPoolCharges(context: ImpHost & ImpVms & ImpMemory): () => Promise<void> {
  const settleImp = async (hotplug: MemoryHotplug, imp: ImpRecord): Promise<void> => {
    const handle = findImpHandle(imp);

    if (handle !== null && imp.state === 'error') {
      const isAlive = await context.vms.probeVm(handle);

      // A restart can end with a surviving replacement before writing vm.json. Only a launch
      // naming this VM proves the page type. After pruning, reserve its maximum until it stops.
      if (isAlive && imp.maxMemoryMib > imp.memoryMib) {
        const launch = await context.db
          .selectFrom('operations')
          .select('id')
          .where('target_id', '=', imp.id)
          .where('kind', 'in', [
            BOOT_KIND,
            RESTORE_BOOT_KIND,
            TEMPLATE_RESTORE_KIND,
            WAKE_KIND,
            CLAIM_WAKE_KIND,
          ])
          .where((eb) =>
            eb(eb.fn<string>('json_extract', ['params', eb.val('$.vmId')]), '=', handle.vmId),
          )
          .executeTakeFirst();

        const work = launch === undefined ? null : await readOperation(context.db, launch.id);

        const schema =
          work?.kind === BOOT_KIND || work?.kind === RESTORE_BOOT_KIND
            ? BootParamsSchema
            : WakeParamsSchema;

        const params = schema.safeParse(work?.params).data;

        const pages =
          params?.impId === imp.id && params.vmId === handle.vmId ? params.hugePages : '2M';

        holdSurvivorPool(context, imp, handle, pages);
      }

      return;
    }

    if (
      handle === null ||
      imp.state !== 'running' ||
      imp.maxMemoryMib <= imp.memoryMib ||
      readVmIdentity(context.findPaths(imp.id))?.hugePages !== '2M'
    ) {
      return;
    }

    try {
      const memory = await hotplug.readGuestMemory(handle);

      await context.admission.settlePool({
        id: imp.id,
        handle,
        baseMib: imp.memoryMib,
        pluggedMib: memory.pluggedMib,
        requestedMib: memory.requestedMib,
      });
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('counts its maximum on the huge page pool, since it cannot be read: {error}', {
          error: getErrorMessage(error),
        });
    }
  };

  return async () => {
    const imps = await listImps(context.db);

    // A cut replacement still has a stopped row and the old VM's identity on disk.
    // Reserve its pages before recovery admits other guests, even when its child parks.
    const restarts = await readOpenOperations(context.db, { kind: RESTART_KIND });

    for (const work of restarts) {
      const imp = imps.find((row) => row.id === work.targetId);

      if (!imp || imp.state !== 'stopped' || imp.memoryMib === imp.maxMemoryMib) {
        continue;
      }

      const step = work.steps.find((entry) => entry.name === 'boot');
      const saved = BootChildSchema.safeParse(step?.undoRecord).data;

      if (!saved) {
        continue;
      }

      const vmId = saved.record.vmId;

      const child = await readOperation(context.db, saved.childId);

      const handle = buildFirecrackerHandle(vmId);

      if (!(await context.vms.probeVm(handle))) {
        continue;
      }

      // If an older daemon pruned the completed child, assume the whole pool charge.
      const schema = child?.kind === TEMPLATE_RESTORE_KIND ? WakeParamsSchema : BootParamsSchema;
      const params = schema.safeParse(child?.params).data;

      const matches =
        child?.parentId === work.id &&
        child.targetId === imp.id &&
        (child.kind === TEMPLATE_RESTORE_KIND || child.kind === RESTORE_BOOT_KIND) &&
        params?.impId === imp.id &&
        params.vmId === vmId;

      const pages = matches ? params.hugePages : '2M';

      holdSurvivorPool(context, imp, handle, pages);
    }

    const hotplug = context.vms.hotplug;

    if (hotplug === null) {
      return;
    }

    await Promise.all(imps.map((imp) => settleImp(hotplug, imp)));
  };
}
