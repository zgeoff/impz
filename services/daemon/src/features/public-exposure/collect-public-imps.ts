import { formatHostLabel } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';

// The imps that the host serves to the internet. One whose label another imp shares is left out,
// because the host serves neither.
export function collectPublicImps(
  imps: readonly Imp[],
  exposed: ReadonlyMap<string, unknown>,
): readonly Imp[] {
  const labels = Map.groupBy(imps, (imp) => formatHostLabel(imp));

  return imps.filter(
    (imp) => exposed.has(imp.id) && labels.get(formatHostLabel(imp))?.length === 1,
  );
}
