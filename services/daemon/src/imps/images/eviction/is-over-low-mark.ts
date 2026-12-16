import type { ImageEvictionConfig } from '../../imps-config';

export function isOverLowMark(
  usage: Readonly<{ usedBytes: number; availableBytes: number }>,
  marks: Readonly<ImageEvictionConfig>,
): boolean {
  return usage.usedBytes * 100 > marks.lowPercent * (usage.usedBytes + usage.availableBytes);
}
