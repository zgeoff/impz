import type { LiveCredential } from '../../../api/types';
import type { Refused } from '../../../core/tables/refused';
import { checkAllowed } from './check-allowed';
import { hasAllGrant } from './has-all-grant';

interface HeldImage {
  readonly name: string;
  readonly ref: string;
}

interface AllowedPin {
  // null for a caller that may pin an image of any ref
  readonly refPrefix: string | null;
}

export function checkImagePin(
  live: LiveCredential,
  image: Readonly<HeldImage>,
): AllowedPin | Refused {
  const denied = checkAllowed(live, 'manage', {
    on: 'image',
    name: image.name,
    ref: image.ref,
    held: true,
  });

  return (
    denied ?? {
      refPrefix: hasAllGrant(live.principal, 'manage') ? null : live.principal.imageRefPrefix,
    }
  );
}
