import type { HostKey } from '@impz/api';
import { loadOrCreateHostKey } from '../identity/trust/load-or-create-host-key';
import { loadOrCreateHostId } from '../platform/host/load-or-create-host-id';

export interface ImpdHost {
  readonly id: string;
  readonly key: HostKey;
}

// This host's ID and its signing key, both read from the data dir or made on the first start.
export async function loadImpdHost(dataDir: string): Promise<ImpdHost> {
  const id = loadOrCreateHostId(dataDir);

  const key = await loadOrCreateHostKey(dataDir, id);

  return { id, key };
}
