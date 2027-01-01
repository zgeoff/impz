import { readFile } from 'node:fs/promises';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import { BootIdentitySchema } from './boot-identity-schema';
import type { BootIdentity } from './boot-identity-schema';

export async function readBootIdentity(paths: Readonly<ImpPaths>): Promise<BootIdentity | null> {
  try {
    const text = await readFile(paths.vmIdentity, 'utf8');

    return BootIdentitySchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}
