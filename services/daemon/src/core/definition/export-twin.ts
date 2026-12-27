import type { EgressPolicy } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { exportImp } from './export-imp';
import type { ImpCopy } from './export-imp';
import { toImpDefinition } from './to-imp-definition';

export function exportTwin(imp: ImpRecord, policy: EgressPolicy | undefined): ImpCopy<'twin'> {
  const parts = policy === undefined ? {} : { 'network-policy': { ...policy, networks: [] } };
  const left = imp.publicAuth === null ? [] : [{ what: 'exposure', why: 'A fork starts private.' }];

  return exportImp('twin', toImpDefinition(imp, []), parts, left);
}
