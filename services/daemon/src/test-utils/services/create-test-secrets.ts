import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { listImps } from '../../core/rows/list-imps';
import { buildSecretTools } from '../../impd/build-secret-tools';
import { createSendWithCA } from '../../platform/http/send-with-ca';
import type { TickerTimer } from '../../platform/process/ticker';
import { createSecretsAndGrants } from '../../services/secrets-and-grants/create-secrets-and-grants';
import type { SecretsAndGrants } from '../../services/secrets-and-grants/types';
import { createTestSecretCore } from './create-test-secret-core';
import { openSecretFiles } from './open-secret-files';

interface TestSecretsHost {
  readonly db: LoggedDatabase;
  readonly dataDir: string;
  readonly tickers: { readonly timer: TickerTimer };
}

// The secrets service on a test's database and data folder, for a broker that the test builds
// beside impd's own.
export async function createTestSecrets(
  host: Readonly<TestSecretsHost>,
): Promise<SecretsAndGrants> {
  const core = await createTestSecretCore(host.db);

  const secrets = createSecretsAndGrants({
    secretTables: core.secretTables,
    imps: core.imps,
    listImps: () => listImps(host.db),
    files: openSecretFiles(host.dataDir),
    isIdentityOn: false,
    oauthFetch: createSendWithCA(fetch),
    resolveUpstream: (upstream) => ({ origin: `https://${upstream}`, ca: null }),
    now: Date.now,
    ...buildSecretTools(host.tickers.timer),
  });

  await secrets.recoverFiles();

  return secrets;
}
