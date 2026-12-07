import * as z from 'zod';
import { ImpPatternSchema } from './imp-pattern-schema';
import { LabelsSchema } from './labels-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';

// '-' is no project
const ProjectEntrySchema = z.union([ProjectNameSchema, z.literal('-')]);

// Every listed dimension must match; an absent one matches all, except that `names` with no
// `projects` matches only imps with no project.
export const MAX_SELECTOR_ENTRIES = 32;

export const SelectorSchema = z.strictObject({
  projects: z.array(ProjectEntrySchema).max(MAX_SELECTOR_ENTRIES).readonly().optional(),
  owners: z.array(PrincipalIdSchema).max(MAX_SELECTOR_ENTRIES).readonly().optional(),

  // each pair must be on the imp
  labels: LabelsSchema.optional(),
  names: z.array(ImpPatternSchema).max(MAX_SELECTOR_ENTRIES).readonly().optional(),
});

export type Selector = z.infer<typeof SelectorSchema>;
