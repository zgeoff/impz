import type { EgressPolicy } from '@impz/api';
import type { StoredImp } from '../write-imp/stored-imp';
import { exportImp } from './export-imp';
import { toImpDefinition } from './to-imp-definition';
import type { Left } from './types';

export function exportTwin(
  imp: StoredImp,
  policy: EgressPolicy & { readonly networks: readonly string[] },
  left: readonly Left[],
) {
  const parts = { 'network-policy': policy };

  return exportImp('twin', toImpDefinition(imp, []), parts, left);
}
