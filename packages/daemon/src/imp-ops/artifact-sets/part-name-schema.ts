import * as z from 'zod';
import { PART_NAMES } from '../../vm/storage/artifacts/constants';

export const PartNameSchema = z.enum(PART_NAMES);
