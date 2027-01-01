import { startTicker } from '../platform/process/ticker';
import type { TickerTimer } from '../platform/process/ticker';
import { writeFileDurably } from '../platform/process/write-file-durably';
import { buildImpdLog } from './build-impd-log';

export function buildHttpsTools(timer?: TickerTimer) {
  return {
    log: buildImpdLog('https'),
    writeFile: writeFileDurably,
    startLoop: (label: string, intervalMs: number, task: () => Promise<void>) =>
      startTicker({ label, intervalMs, task, timer }),
  };
}
