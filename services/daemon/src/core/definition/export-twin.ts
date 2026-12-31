import type { EgressPolicy } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { exportImp } from './export-imp';
import { toImpDefinition } from './to-imp-definition';

export function exportTwin(
  imp: ImpRecord,
  policy: EgressPolicy & { readonly networks: readonly string[] },
) {
  const exposure = pickCopyExposure('twin', imp.publicAuth !== null);
  const parts = { 'network-policy': policy };
  const left = exposure.left === null ? [] : [exposure.left];

  return exportImp('twin', toImpDefinition(imp, []), parts, left);
}
