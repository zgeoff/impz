import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { createSendWithCA } from '../../platform/http/send-with-ca';
import type { TickerTimer } from '../../platform/process/ticker';
import { createSecretsAndGrants } from '../../services/secrets-and-grants/create-secrets-and-grants';
import { createSecretFiles } from '../../services/secrets-and-grants/secrets/secret-files';
import type { SecretsAndGrants } from '../../services/secrets-and-grants/types';
import { createTestSecretCore } from './create-test-secret-core';

interface TestSecretsHost {
  readonly db: ImpDatabase;
  readonly dataDir: string;
  readonly tickers: { readonly timer: TickerTimer };
}

// The secrets service on a test's database and data folder, for a broker that the test builds
// beside impd's own.
export async function createTestSecrets(
  host: Readonly<TestSecretsHost>,
): Promise<SecretsAndGrants> {
  const core = await createTestSecretCore(host.db);

  return createSecretsAndGrants({
    secretTables: core.secretTables,
    imps: core.imps,
    listImps: () => listImps(host.db),
    files: createSecretFiles(host.dataDir),
    isIdentityOn: false,
    oauthFetch: createSendWithCA(fetch),
    resolveUpstream: (upstream) => ({ origin: `https://${upstream}`, ca: null }),
    now: Date.now,
    timer: host.tickers.timer,
  });
}
