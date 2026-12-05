import * as z from 'zod';
import { isImpRef } from './is-imp-ref';

// One validated string on the wire, so the JSON Schemas stay a string.
export const ImpRefSchema = z.string().refine(isImpRef, 'an imp ID, a name, or project/name');
