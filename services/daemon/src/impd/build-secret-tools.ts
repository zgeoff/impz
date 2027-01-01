import { startTicker } from '../platform/process/ticker';
import type { TickerTimer } from '../platform/process/ticker';
import { buildImpdLog } from './build-impd-log';

export function buildSecretTools(timer?: TickerTimer) {
  return {
    log: buildImpdLog('broker'),
    startLoop: (label: string, intervalMs: number, task: () => Promise<void>) =>
      startTicker({ label, intervalMs, firstDelayMs: 0, task, timer }),
  };
}
