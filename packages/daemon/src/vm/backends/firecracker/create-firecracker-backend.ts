import { existsSync } from 'node:fs';
import type { HostIdentity } from '../../sleep/vm-identity';
import type { VmBackend } from '../vm-backend';
import { findIncompatibility } from './find-incompatibility';
import { toHostMemoryIdentity } from './to-host-memory-identity';

export function createFirecrackerBackend(host: Readonly<HostIdentity>): VmBackend {
  return {
    readHostIdentity: () => toHostMemoryIdentity(host),
    findIncompatibility: (memory, hostIdentity) =>
      findIncompatibility(memory, hostIdentity, existsSync),
  };
}
