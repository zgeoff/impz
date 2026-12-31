import type { Left } from '../../core/definition/types';

// what the copy of an imp leaves out when its host held no copy of its image
export const ABSENT_IMAGE: Left = {
  what: 'image',
  why: 'The host held no copy of the image.',
};
