import * as z from 'zod';

export const ScopeSchema = z.enum(['read', 'exec', 'manage']);

export type Scope = z.infer<typeof ScopeSchema>;
