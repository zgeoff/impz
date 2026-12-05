import * as z from 'zod';
import { LabelsSchema } from './labels-schema';
import { NameSchema } from './name-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';

export const ImpAttributesSchema = z.object({
  id: z.string(),
  name: NameSchema,
  project: ProjectNameSchema.nullable(),

  // null for an imp created before owners
  owner: PrincipalIdSchema.nullable(),
  labels: LabelsSchema,
});

export type ImpAttributes = z.infer<typeof ImpAttributesSchema>;
