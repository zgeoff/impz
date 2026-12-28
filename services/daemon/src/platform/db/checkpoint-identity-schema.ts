import { ImpIDSchema } from '@impz/api';
import * as z from 'zod';

const CaptureSchema = z.strictObject({ origin: ImpIDSchema, wasPending: z.boolean() }).readonly();

export const CheckpointIdentitySchema = z
  .unknown()
  .transform((value) => CaptureSchema.safeParse(value).data)
  .optional();
