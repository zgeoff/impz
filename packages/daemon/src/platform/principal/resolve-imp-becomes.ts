import type { ImpAttributes } from '@impz/api';

interface ImpChange {
  // null takes the imp out of its project; undefined leaves it where it is
  readonly project?: string | null | undefined;

  // replaces the whole set; undefined leaves the labels as they are
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

// The imp as an imps.update leaves it. The access check and the write both call this, so what
// the check allows is what the write makes.
export function resolveImpBecomes(
  imp: Readonly<ImpAttributes>,
  change: Readonly<ImpChange>,
): ImpAttributes {
  return {
    ...imp,
    project: change.project === undefined ? imp.project : change.project,
    labels: change.labels ?? imp.labels,
  };
}
