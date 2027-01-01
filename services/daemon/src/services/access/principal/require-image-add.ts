import type { LiveCredential } from '../../../api/types';
import { requireAllowed } from './require-allowed';

interface AddedImage {
  readonly name: string;
  readonly ref: string;
}

export function requireImageAdd(live: LiveCredential, image: Readonly<AddedImage>): void {
  requireAllowed(live, 'manage', {
    on: 'image',
    name: image.name,
    ref: image.ref,
    sourceImp: null,
    held: false,
  });
}
