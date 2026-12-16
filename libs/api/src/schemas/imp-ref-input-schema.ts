import * as z from 'zod';
import { ImpRefSchema } from './imp-ref-schema';

// The field keeps the name `name` until the next major version.
export const ImpRefInputSchema = z.strictObject({ name: ImpRefSchema });
