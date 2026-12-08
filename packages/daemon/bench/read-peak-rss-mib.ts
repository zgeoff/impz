import { readFileSync, writeFileSync } from 'node:fs';

const MIB_PER_KIB = 1 / 1024;

// the most resident memory this process has held, from the kernel's high-water mark
export function readPeakRssMiB(): number {
  const status = readFileSync('/proc/self/status', 'utf8');
  const match = /^VmHWM:\s+(?<kib>\d+) kB$/mu.exec(status);

  if (match?.groups?.['kib'] === undefined) {
    throw new Error('/proc/self/status has no VmHWM line');
  }

  return Math.round(Number(match.groups['kib']) * MIB_PER_KIB);
}

// starts the high-water mark over from the current resident memory, so the next read covers only
// what runs after this call
export function resetPeakRss(): void {
  writeFileSync('/proc/self/clear_refs', '5');
}
