import { DELTA_PAGE_BYTES } from './constants';

export function roundToPages(bytes: number): number {
  return Math.ceil(bytes / DELTA_PAGE_BYTES) * DELTA_PAGE_BYTES;
}
