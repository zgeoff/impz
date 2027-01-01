import { readFileSync } from 'node:fs';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import { BootIdentitySchema } from './boot-identity-schema';
import type { BootIdentity } from './boot-identity-schema';

export function readBootIdentitySync(paths: Readonly<ImpPaths>): BootIdentity | null {
  try {
    return BootIdentitySchema.parse(JSON.parse(readFileSync(paths.vmIdentity, 'utf8')));
  } catch {
    return null;
  }
}
