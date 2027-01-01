import type { ImpAttributes } from '@impz/api';
import { findField } from './find-field';
import { readPlacement } from './read-placement';
import type { Target } from './types';

// A create that names no imp gets a name from impd, which no name pattern is promised to reach,
// so it is checked as the empty name, which only a grant on everything reaches. A fork takes the
// source's project and labels for each the input leaves out; a null project is not left out.
export function readCreateTarget(input: unknown, source: Readonly<ImpAttributes> | null): Target {
  const placement = readPlacement(input);

  return {
    on: 'create',
    creates: {
      name: findField(input, 'name') ?? '',
      project: placement.project === undefined ? (source?.project ?? null) : placement.project,
      labels: placement.labels ?? source?.labels ?? {},
    },
  };
}
