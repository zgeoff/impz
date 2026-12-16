import * as z from 'zod';

export const ImpPatternSchema = z
  .string()
  .regex(
    /^[a-z*][a-z0-9*-]{0,30}$/u,
    'must be an imp name, with * for any run of characters, such as dev-*',
  );
