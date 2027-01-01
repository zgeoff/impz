import type { ImpRecord } from '../../../platform/db/list-imps';
import type { VmPlacement } from '../../drivers/vm/types';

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
