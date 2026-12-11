import * as z from 'zod';
import { PART_NAMES } from './constants';
import type { DeltaPart } from './types';

// `delta-0` to `delta-4095`, with no leading zero, so each layer of a history has one name
const DELTA_PART = /^delta-(?:0|[1-9]\d{0,3})$/u;

// a part name that a manifest, a row or a fetch plan carries: one of the fixed names, or a layer of a
// checkpoint history
export const PartNameSchema = z.union([
  z.enum(PART_NAMES),
  z.custom<DeltaPart>((value) => typeof value === 'string' && DELTA_PART.test(value)),
]);
