import { CREATE_STAGE_PREFIX } from './constants';

export function toStageKey(operationId: string): string {
  return `${CREATE_STAGE_PREFIX}${operationId}`;
}
