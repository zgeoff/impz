import type { Left } from '../../core/definition/types';

export const NOT_BACKED_UP_REASON = 'created with backup off';

// what the copy of an imp leaves out when its host held no copy of its image
export const ABSENT_IMAGE: Left = {
  what: 'image',
  why: 'The host held no copy of the image.',
};
