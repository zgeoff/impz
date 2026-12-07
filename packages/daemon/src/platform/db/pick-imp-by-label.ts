import { formatHostLabel } from '@impz/api';

// The imp whose host label equals `label`. None when no imp holds it, and none when more than one
// does: a host that holds two such imps serves neither.
export function pickImpByLabel<Row extends Readonly<{ project: string | null; name: string }>>(
  rows: readonly Row[],
  label: string,
): Row | undefined {
  const holders = collectImpsByLabel(rows, label);

  return holders.length === 1 ? holders[0] : undefined;
}

export function collectImpsByLabel<Row extends Readonly<{ project: string | null; name: string }>>(
  rows: readonly Row[],
  label: string,
): Row[] {
  return rows.filter((row) => formatHostLabel(row) === label);
}
