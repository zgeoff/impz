import type { GuestArch } from './types.ts';

// A step that names no architecture builds for x86_64, as every release script did before arm64.
export function parseGuestArch(arg: string | undefined): GuestArch {
  if (arg === undefined || arg === 'x86_64') {
    return 'x86_64';
  }

  if (arg === 'arm64') {
    return 'arm64';
  }

  throw new Error(`the architecture is ${arg}, want x86_64 or arm64`);
}
