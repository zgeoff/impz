import { NameSchema } from '@impz/api';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { BUILDER_IMAGE } from './constants';

// Refuses the one name that impd keeps for itself.
export function checkClientName(name: string): Refused | null {
  const clientName = NameSchema.parse(name);

  return clientName === BUILDER_IMAGE
    ? buildRefused(
        'BAD_REQUEST',
        `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
      )
    : null;
}
