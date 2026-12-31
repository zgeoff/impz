import type { UffdStats } from '../../../vm/runtime';

export function formatPageHandler(stats: Readonly<UffdStats> | undefined): string {
  return stats === undefined
    ? ''
    : `; page handler faults=${String(stats.faults)} blocks=${String(stats.blocks)} serve=${String(stats.serveMs)}ms`;
}
