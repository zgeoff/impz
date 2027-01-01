import { formatImpRef } from '@impz/api';
import type { Imp } from '@impz/api';
import { formatMib } from '@impz/shared';
import { formatCpuUse } from './format-cpu-use';
import { formatDiskUsage } from './format-disk-usage';
import { formatNote } from './format-note';
import type { Row } from './format-table';

export function toImpRow(imp: Imp): Row {
  return [
    formatImpRef(imp),
    imp.state,
    imp.image,
    String(imp.vcpus),
    formatMemory(imp),
    imp.ramMib === undefined ? '-' : `${String(imp.ramMib)} MiB`,
    formatMib(imp.diskMib),
    formatDiskUsage(imp.diskUsage),
    formatCpuUse(imp),
    typeof imp.sessions === 'number' ? String(imp.sessions) : '-',
    imp.ip,
    imp.url,
    formatNote(imp),
  ];
}

function formatMemory(imp: Imp): string {
  if (imp.maxMemoryMib === imp.memoryMib) {
    return `${String(imp.memoryMib)} MiB`;
  }

  const nowMib = imp.memoryMib + (imp.pluggedMib ?? 0);

  return `${String(nowMib)}/${String(imp.maxMemoryMib)} MiB`;
}
