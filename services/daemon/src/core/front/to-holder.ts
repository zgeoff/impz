import { toTagged } from '@zgeoff/std';
import type { Holder } from '../types';

export type PickLegacyHolder = (feature: string, key: string) => string | null;

export function toHolder(pickLegacy: PickLegacyHolder, feature: string, key: string): Holder {
  return toTagged<Holder>(pickLegacy(feature, key) ?? `set:${feature}/${key}`);
}
