import * as z from 'zod';
import { ImpPatternSchema } from './imp-pattern-schema';
import { LabelsSchema } from './labels-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';

// '-' is no project
const ProjectEntrySchema = z.union([ProjectNameSchema, z.literal('-')]);

const SelectorShape = {
  projects: z.array(ProjectEntrySchema).readonly().optional(),
  owners: z.array(PrincipalIdSchema).readonly().optional(),

  // each pair must be on the imp
  labels: LabelsSchema.optional(),
  names: z.array(ImpPatternSchema).readonly().optional(),
};

// Every listed dimension must match; an absent one matches all, except that `names` with no
// `projects` matches only imps with no project.
export const SelectorSchema = z.strictObject(SelectorShape);

// What a call sends: strict down to each owner, so no key of an owner is dropped unread. A stored
// selector or one that impd reports keeps the lenient owners that an older impd wrote.
export const SelectorInputSchema = z.strictObject({
  ...SelectorShape,
  owners: z.array(PrincipalIdSchema.strict()).readonly().optional(),
});

export type Selector = z.infer<typeof SelectorSchema>;
