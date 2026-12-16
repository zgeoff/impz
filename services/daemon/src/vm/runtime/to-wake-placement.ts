import type { VmPlacement } from './vm-runtime';
import type { WakeParams } from './wake-params';

export function toWakePlacement(params: WakeParams): VmPlacement {
  return {
    impId: params.impId,
    slot: params.slot,
    cpu: params.cpu,
    memoryMib: params.memoryMib,
    jailUid: params.jailUid,
  };
}
