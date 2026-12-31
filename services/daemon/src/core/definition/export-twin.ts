import type { EgressPolicy } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { exportImp } from './export-imp';
import { toImpDefinition } from './to-imp-definition';

export function exportTwin(imp: ImpRecord, policy: EgressPolicy | undefined) {
  const carried = policy === undefined ? null : pickCopyPolicy('twin', policy);
  const exposure = pickCopyExposure('twin', imp.publicAuth !== null);
  const parts = carried === null ? {} : { 'network-policy': carried };
  const left = exposure.left === null ? [] : [exposure.left];

  return exportImp('twin', toImpDefinition(imp, []), parts, left);
}
