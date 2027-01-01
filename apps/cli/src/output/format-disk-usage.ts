import type { Imp } from '@impz/api';
import { formatBytes } from '@impz/shared';

export function formatDiskUsage(usage: Imp['diskUsage']): string {
  if (usage === undefined) {
    return '-';
  }

  const bound = usage.isUpperBound ? '<=' : '';

  return `${bound}${formatBytes(usage.bytes)}`;
}
