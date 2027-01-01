import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config';
import { loadOrCreateBrokerCa } from '../features/credential-broker/tls/broker-ca';
import { resolveTestRegistry } from '../resolve-test-registry';
import type { ImpdDeps } from './impd-deps';

// What the firewall and the broker are made from that takes a wait
export async function loadImpdFirewall(
  config: Config,
  deps: Readonly<Pick<ImpdDeps, 'broker' | 'clock' | 'testRegistry'>>,
) {
  const ca = await loadOrCreateBrokerCa(
    join(config.dataDir, 'broker', 'ca'),
    deps.broker?.now ?? deps.clock.now,
  );

  const testRegistry = await resolveTestRegistry(config.build.testRegistry, {
    readAddress: async (name) => {
      const resolved = await lookup(name, { family: 4 });

      return resolved.address;
    },
    readCA: (path) => readFile(path, 'utf8'),
    ...deps.testRegistry,
  });

  return { ca, testRegistry };
}
