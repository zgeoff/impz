import * as z from 'zod';

export const GuestArchSchema = z.enum(['x86_64', 'arm64']);

export type GuestArch = z.infer<typeof GuestArchSchema>;
