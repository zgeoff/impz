import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateBrokerCa } from '@impz/daemon/host/features/credential-broker/tls/broker-ca';

interface CaFiles {
  readonly certPem: string;
  readonly keyPem: string;
}

// a broker CA takes impd about 5 ms to make and a copy almost nothing, so a test process makes one
const TEMPLATE: { ca?: CaFiles } = {};

// Writes the CA files where impd's broker loads them from, unless the data dir holds a CA already.
export async function writeTemplateBrokerCa(dataDir: string): Promise<void> {
  const directory = join(dataDir, 'broker', 'ca');
  const certPath = join(directory, 'ca.pem');
  const keyPath = join(directory, 'ca.key');

  if (existsSync(certPath) || existsSync(keyPath)) {
    return;
  }

  TEMPLATE.ca ??= await createTemplateCa();

  const ca = TEMPLATE.ca;

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, ca.keyPem, { mode: 0o600 });
  writeFileSync(certPath, ca.certPem, { mode: 0o644 });
}

async function createTemplateCa(): Promise<CaFiles> {
  const directory = mkdtempSync(join(tmpdir(), 'imp-broker-ca-'));

  try {
    await loadOrCreateBrokerCa(directory, Date.now);

    return {
      certPem: readFileSync(join(directory, 'ca.pem'), 'utf8'),
      keyPem: readFileSync(join(directory, 'ca.key'), 'utf8'),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
