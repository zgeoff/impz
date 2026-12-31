import type { ImpRecord } from '../../../platform/db/list-imps';
import type { VmPlacement } from '../../../vm/runtime/vm-runtime';

export function buildPlacement(
  imp: Pick<ImpRecord, 'id' | 'slot' | 'cpu' | 'memoryMib' | 'jailUid'>,
): VmPlacement {
  return {
    impId: imp.id,
    slot: imp.slot,
    cpu: imp.cpu,
    memoryMib: imp.memoryMib,
    jailUid: imp.jailUid,
  };
}
