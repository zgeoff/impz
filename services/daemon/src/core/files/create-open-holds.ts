import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Holder, Holds } from './types';

export function createOpenHolds(): (feature: string) => Holds {
  const opened = new Set<string>();

  return (feature) => {
    invariant(
      /^[a-z][a-z\d-]*$/u.test(feature) && !feature.startsWith('files-'),
      'Invalid hold owner.',
    );

    invariant(!opened.has(feature), `Holds for ${feature} are already open.`);

    opened.add(feature);

    return { buildHolder: (key) => toTagged<Holder>(`${feature}:${key}`) };
  };
}
