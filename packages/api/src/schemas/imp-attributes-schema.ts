import * as z from 'zod';
import { isProjectImpName } from './is-project-imp-name';
import { LabelsSchema } from './labels-schema';
import { NameSchema } from './name-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';

export const ImpAttributesSchema = z
  .object({
    id: z.string(),
    name: NameSchema,
    project: ProjectNameSchema.nullable(),

    // null for an imp created before owners
    owner: PrincipalIdSchema.nullable(),
    labels: LabelsSchema,
  })
  .refine((attributes) => attributes.project === null || isProjectImpName(attributes.name), {
    message: 'a name in a project is 3 or more characters with no --',
    path: ['name'],
  });

export type ImpAttributes = z.infer<typeof ImpAttributesSchema>;
