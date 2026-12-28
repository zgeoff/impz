import type { HostKey } from '@impz/api';
import { loadOrCreateHostKey } from '../identity/trust/load-or-create-host-key';
import { readHostIdentity } from './create-parts';

export interface ImpdHost {
  readonly id: string;
  readonly key: HostKey;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
}

// This host's ID and its signing key, both read from the data dir or made on the first start.
export async function loadImpdHost(dataDir: string): Promise<ImpdHost> {
  const identity = readHostIdentity(dataDir);

  const signer = await loadOrCreateHostKey(dataDir, identity.issuer);

  return { id: identity.hostID, ...signer };
}
