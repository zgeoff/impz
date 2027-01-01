import type { Imp } from '@impz/api';
import { formatMib } from '@impz/shared';
import { formatDiskUsage } from './format-disk-usage';

export function formatDiskUse(imp: Imp): string {
  return `${formatDiskUsage(imp.diskUsage)} / ${formatMib(imp.diskMib)}`;
}
