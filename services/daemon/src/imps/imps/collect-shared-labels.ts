import { formatHostLabel, formatImpRef } from '@impz/api';

// Each host label that more than one imp holds, with those imps' references. The host serves
// none of them at that label.
export function collectSharedLabels(
  imps: readonly Readonly<{ project: string | null; name: string }>[],
): { readonly label: string; readonly imps: readonly string[] }[] {
  const byLabel = Map.groupBy(imps, (imp) => formatHostLabel(imp));

  return [...byLabel]
    .filter(([, holders]) => holders.length > 1)
    .map(([label, holders]) => ({ label, imps: holders.map((holder) => formatImpRef(holder)) }));
}
