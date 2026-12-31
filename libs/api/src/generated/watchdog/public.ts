import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

export const PUBLIC = {
  impFields: { agentSilentSince: z.date().optional(), keptMemory: z.string().optional() },
} as const satisfies PublicPart;
