import * as z from 'zod';

// `iss` is `host:<hostId>` for this impd, and `sub` is `token:<id>`, `ssh:<fingerprint>`,
// `tailnet:<login>`, `tailnet-node:<stable node ID>`, `grant:<id>`, `service:<name>` or `imp:<id>`;
// the root token is `token:root`.
export const PrincipalIdSchema = z.object({
  iss: z.string().min(1),
  sub: z.string().min(1),
});

export type PrincipalId = z.infer<typeof PrincipalIdSchema>;
