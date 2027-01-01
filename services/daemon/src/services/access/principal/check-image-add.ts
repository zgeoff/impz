import type { LiveCredential } from '../../../api/types';
import type { Refused } from '../../../core/tables/refused';
import { checkAllowed } from './check-allowed';

interface AddedImage {
  readonly name: string;
  readonly ref: string;
}

export function checkImageAdd(live: LiveCredential, image: Readonly<AddedImage>): Refused | null {
  return checkAllowed(live, 'manage', {
    on: 'image',
    name: image.name,
    ref: image.ref,
    held: false,
  });
}
