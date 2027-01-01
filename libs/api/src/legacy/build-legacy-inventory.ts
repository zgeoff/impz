import { COMMON_ERROR_STATUSES } from '@orpc/client';
import {
  CAPTURE_ERRORS,
  COMMON_ERRORS,
  LEGACY_ERRORS,
  RESTORE_ERRORS,
} from '../contract/imp-errors';
import { ForkResultSchema } from '../schemas/fork-result-schema';
import { UpdateResultSchema } from '../schemas/imp-schema';
import { SYSTEM_FEATURES } from '../schemas/system-info-schema';

export function buildLegacyInventory() {
  return {
    flags: Object.keys(SYSTEM_FEATURES),
    fields: Object.keys({ ...ForkResultSchema.shape, ...UpdateResultSchema.shape }),
    errors: [
      ...Object.keys(LEGACY_ERRORS),
      ...Object.keys(COMMON_ERRORS),
      ...Object.keys(RESTORE_ERRORS),
      ...Object.keys(CAPTURE_ERRORS),
    ],
    reserved: Object.keys(COMMON_ERROR_STATUSES),
  };
}
