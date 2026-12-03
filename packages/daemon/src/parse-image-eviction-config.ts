import type { ImageEvictionConfig } from './imps/imps-config';

export function parseImageEvictionConfig(
  highPercent: number | undefined,
  lowPercent: number | undefined,
): ImageEvictionConfig | null {
  if (highPercent === undefined && lowPercent === undefined) {
    return null;
  }

  if (highPercent === undefined || lowPercent === undefined) {
    throw new Error(
      'IMP_IMAGE_EVICT_HIGH_PERCENT and IMP_IMAGE_EVICT_LOW_PERCENT go together; set both or neither',
    );
  }

  if (lowPercent >= highPercent) {
    throw new Error(
      `IMP_IMAGE_EVICT_LOW_PERCENT ${String(lowPercent)} must be below IMP_IMAGE_EVICT_HIGH_PERCENT ${String(highPercent)}`,
    );
  }

  return { highPercent, lowPercent };
}
