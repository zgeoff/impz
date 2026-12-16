import * as z from 'zod';

export const IMP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const ImpIDSchema = z.string().regex(IMP_ID_PATTERN, 'an imp ID');
