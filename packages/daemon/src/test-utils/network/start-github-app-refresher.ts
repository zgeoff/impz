import { SECRET_PRESETS } from '@impz/api';
import { network } from '@impz/shared/test-utils/network';
import { createOAuthRefresher } from '../../network/broker/secrets/oauth-refresher';
import { parseOAuthState } from '../../network/broker/secrets/parse-oauth-state';
import { buildValueFile } from '../../network/broker/secrets/secret-files';
import type { SecretFiles } from '../../network/broker/secrets/secret-files';
import { SECRET_KINDS } from '../../network/broker/secrets/secret-kinds';
import { createSecret } from '../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { TickerTimer } from '../../platform/process/ticker';
import { buildMockGithubAppKey } from './build-mock-github-app-key';
import { createStubGithubAppEndpoint } from './create-stub-github-app-endpoint';

interface GithubAppRefresherOptions {
  readonly db: ImpDatabase;
  readonly files: SecretFiles;
  readonly storedKey?: string;
  readonly timer?: TickerTimer;
}

// A github-app secret named `app` for installation 4242, its refresher on a clock the test moves,
// and GitHub's installation token endpoint.
export async function startGithubAppRefresher(options: Readonly<GithubAppRefresherOptions>) {
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const key = buildMockGithubAppKey();
  const endpoint = createStubGithubAppEndpoint();
  const valueFile = buildValueFile('app');

  network.use(endpoint.handler);

  options.files.write(
    valueFile,
    SECRET_KINDS['github-app'].formatValueFile(options.storedKey ?? key.privateKeyPem),
  );

  await createSecret(options.db, {
    name: 'app',
    kind: 'github-app',
    rules: SECRET_PRESETS.github.rules,
    env: SECRET_PRESETS.github.env,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
    valueFile,
  });

  const refresher = createOAuthRefresher({
    db: options.db,
    files: options.files,
    resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
    now: () => clock.nowMs,
    timer: options.timer,
  });

  return {
    clock,
    key,
    endpoint,
    refresher,
    readState: () => parseOAuthState(options.files.read(valueFile) ?? ''),
    readCredential: () =>
      SECRET_KINDS['github-app'].findCredential(options.files.read(valueFile) ?? '', clock.nowMs),
  };
}
