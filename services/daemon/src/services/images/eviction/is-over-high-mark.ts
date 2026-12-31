import type { DiskRoom, EvictionMarks } from '../types';

export function isOverHighMark(usage: Readonly<DiskRoom>, marks: Readonly<EvictionMarks>): boolean {
  return usage.usedBytes * 100 >= marks.highPercent * (usage.usedBytes + usage.availableBytes);
}
