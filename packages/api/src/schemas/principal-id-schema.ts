import * as z from 'zod';

// `iss` is `host:<hostId>` for this impd, and `sub` is `token:<id>`, `ssh:<fingerprint>`,
// `tailnet:<login>`, `grant:<id>` or `imp:<id>`.
export const PrincipalIdSchema = z.object({
  iss: z.string().min(1),
  sub: z.string().min(1),
});

export type PrincipalId = z.infer<typeof PrincipalIdSchema>;
