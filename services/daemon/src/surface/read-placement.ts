import { LabelsSchema, ProjectNameSchema } from '@impz/api';
import type { ImpAttributes } from '@impz/api';
import * as z from 'zod';
import { resolveImpBecomes } from '../platform/principal/resolve-imp-becomes';

// What a call puts an imp in: the project and labels the input names, each left out when it names
// none.
const PlacementSchema = z.object({
  project: ProjectNameSchema.nullable().optional(),
  labels: LabelsSchema.optional(),
});

export type Placement = z.infer<typeof PlacementSchema>;

// An input that does not parse names no placement; the contract refuses it afterwards.
export function readPlacement(input: unknown): Placement {
  const parsed = PlacementSchema.safeParse(input);

  return parsed.success ? parsed.data : {};
}

// The imp as an update leaves it, for an update that changes its project or labels.
export function readBecomes(
  procedure: string,
  input: unknown,
  imps: readonly ImpAttributes[],
): ImpAttributes | null {
  const [imp] = imps;
  const change = readPlacement(input);

  if (procedure !== 'imps.update' || imp === undefined) {
    return null;
  }

  return change.project === undefined && change.labels === undefined
    ? null
    : resolveImpBecomes(imp, change);
}
