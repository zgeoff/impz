import type { LiveCredential } from '../../../platform/db/types';
import { hasAllGrant } from './has-all-grant';
import { requireAllowed } from './require-allowed';

interface HeldImage {
  readonly name: string;
  readonly ref: string;
}

export function requireImagePin(live: LiveCredential, image: Readonly<HeldImage>): string | null {
  requireAllowed(live, 'manage', {
    on: 'image',
    name: image.name,
    ref: image.ref,
    sourceImp: null,
    held: true,
  });

  return hasAllGrant(live.principal, 'manage') ? null : live.principal.imageRefPrefix;
}
