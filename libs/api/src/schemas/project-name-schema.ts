import * as z from 'zod';

export const ProjectNameSchema = z
  .string()
  .regex(
    /^(?!-)(?!.*--)(?!.*-$)[a-z0-9-]{3,30}$/u,
    'must be 3 to 30 lowercase letters, digits or hyphens, with no leading, trailing or doubled hyphen',
  );
