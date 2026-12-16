import { SLEEP_STAGE_PREFIX } from './constants';

export function buildSleepStageKey(impId: string, operationId: string): string {
  return `${impId}/${SLEEP_STAGE_PREFIX}${operationId}`;
}
