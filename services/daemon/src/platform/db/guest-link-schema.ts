import * as z from 'zod';

export const GuestLinkSchema = z.strictObject({
  ip: z.string(),
  gateway: z.string(),
  mac: z.string(),
  gatewayMac: z.string(),
  ip6: z.string().nullable(),
  gateway6: z.string().nullable(),
});
