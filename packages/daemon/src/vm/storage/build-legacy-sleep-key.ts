import { LEGACY_SLEEP_NAME } from './constants';

export function buildLegacySleepKey(impId: string): string {
  return `${impId}/${LEGACY_SLEEP_NAME}`;
}
