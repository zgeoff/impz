import type { PageHandlerStats } from '../../drivers/vm/types';

export function formatPageHandler(stats: Readonly<PageHandlerStats> | undefined): string {
  return stats === undefined
    ? ''
    : `; page handler faults=${String(stats.faults)} blocks=${String(stats.blocks)} serve=${String(stats.serveMs)}ms`;
}
