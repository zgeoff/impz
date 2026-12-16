import * as z from 'zod';

export const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/v);
