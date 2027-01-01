import * as z from 'zod';

export const ImpAddressSchema = z.object({
  kind: z.enum([
    // the name that only this host resolves
    'local',

    // the host's own domain
    'https',

    // the same domain, from the internet
    'public',

    // the imp's own port, on the tailnet name of the host
    'tailnet',

    // the imp's own name on the tailnet
    'tailnet-name',
  ]),
  url: z.url(),

  // the service that it leads to; null for the imp's own HTTP port
  service: z.string().nullable(),
});

export type ImpAddress = z.infer<typeof ImpAddressSchema>;
