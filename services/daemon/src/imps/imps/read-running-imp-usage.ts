import { listImps } from '../../platform/db/list-imps';
import type { ResourceDelta } from '../../platform/telemetry/resource-delta';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { findImpHandle } from './find-imp-handle';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';

export async function readRunningImpUsage(
  context: ImpHost & ImpVms & ImpMemory,
): Promise<ResourceDelta[]> {
  const finishSample = context.faults.startSample();

  const imps = await listImps(context.db);

  const deltas: ResourceDelta[] = [];

  const running = new Set<string>();

  for (const imp of imps) {
    const handle = findImpHandle(imp);

    if (imp.state !== 'running' || handle === null) {
      continue;
    }

    running.add(imp.id);

    const delta = await context.resources.readVmUsage({
      impId: imp.id,
      handle,
      tap: context.findAddress(imp.slot).tap,
    });

    if (delta !== null) {
      deltas.push(delta);
    }
  }

  const flag = context.kernelOops.readFlag();

  finishSample(imps, flag === 'clear');

  if (flag === 'set' && context.kernelOops.readOopsSeenAt() !== null) {
    context.kernelOops.readOopsOwners(context.resources.listThreadOwners);
  }

  context.resources.keepOnly(running);

  return deltas;
}

export async function startCounting(
  context: ImpVms & ImpMemory,
  imp: Readonly<{ id: string; slot: number }>,
  handle: VmHandle,
): Promise<void> {
  await context.resources.startCounting({
    impId: imp.id,
    handle,
    tap: context.findAddress(imp.slot).tap,
  });

  if (context.kernelOops.readFlag() === 'clear') {
    context.faults.rememberClearSample(imp.id, handle.vmId);
  }
}
