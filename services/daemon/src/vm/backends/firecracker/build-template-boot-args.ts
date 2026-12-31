import type { GuestArch } from '@impz/api';
import { pickBaseBootArgs } from './setup-vm';

export function buildTemplateBootArgs(arch: GuestArch): string {
  return [...pickBaseBootArgs(arch), 'imp.template=1'].join(' ');
}
