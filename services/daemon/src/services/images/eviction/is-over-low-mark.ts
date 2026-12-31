import type { DiskRoom, EvictionMarks } from '../types';

export function isOverLowMark(usage: Readonly<DiskRoom>, marks: Readonly<EvictionMarks>): boolean {
  return usage.usedBytes * 100 > marks.lowPercent * (usage.usedBytes + usage.availableBytes);
}
