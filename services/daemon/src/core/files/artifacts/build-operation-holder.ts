import { OPERATION_HOLDER_PREFIX } from './constants';
import type { ArtifactHolder } from './types';

export function buildOperationHolder(operationId: string): ArtifactHolder {
  return `${OPERATION_HOLDER_PREFIX}${operationId}`;
}
