import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { requireWakeMemory } from './require-wake-memory';
import type { LoadCalls } from './types';

export async function admitRecoveredWake(
  calls: Pick<LoadCalls, 'admitImp' | 'requireStart' | 'restoreMemory' | 'spendMemory'>,
  params: WakeParams,
  signal: AbortSignal,
  step: 'launch' | 'loadMemory' | 'resume',
): Promise<void> {
  // The caller of a boot template's restore admits it, and a restart that loses the grant fails it.
  if (params.template !== null) {
    throw new Error(`the restore of a boot template into VM ${params.vmId} lost its memory grant`);
  }

  // Only a resume's start transaction can have removed the sleep tag.
  const artifactId = step === 'resume' ? requireWakeMemory(params).artifactId : null;

  try {
    await calls.admitImp(params.impId, {
      hugePages: params.hugePages,
      handle: buildFirecrackerHandle(params.vmId),
      ...(step === 'launch' && { isBeforeLaunch: true }),
      signal,
    });

    await calls.requireStart(params.impId, signal);
  } catch (error) {
    if (artifactId !== null) {
      await calls.restoreMemory(params.impId, artifactId);
    }

    throw error;
  }

  if (artifactId !== null) {
    await calls.spendMemory(params.impId, artifactId);
  }
}
