import { getErrorMessage } from '@impz/shared';
import type { Log } from '../../../core/tables/types';
import type { SecretFiles } from '../secrets/secret-files';
import { listSecrets } from '../storage/list-secrets';
import type { SecretTables } from '../storage/types';
import {
  formatGithubAppFile,
  parseGithubAppFile,
  parseLegacyGithubAppFile,
} from './github-app-file';

interface RewriteDeps {
  readonly storage: SecretTables;
  readonly files: Pick<SecretFiles, 'read' | 'rewrite' | 'list'>;
  readonly log: Log;
}

// An impd that kept the installation token in the value file leaves files that hold one. Each
// is written again as the key and the outcome of the last mint.
export async function rewriteGithubAppFiles(deps: RewriteDeps): Promise<void> {
  const files = deps.files;

  const secrets = await listSecrets(deps.storage);

  rewriteUnnamedFiles(deps, new Set(secrets.map((secret) => secret.valueFile)));

  for (const secret of secrets) {
    if (secret.kind !== 'github-app') {
      continue;
    }

    try {
      const text = files.read(secret.valueFile);

      if (text === null || parseGithubAppFile(text) !== null) {
        continue;
      }

      const rewritten = parseLegacyGithubAppFile(text);

      if (rewritten !== null) {
        files.rewrite(secret.valueFile, formatGithubAppFile(rewritten));
      }
    } catch (error) {
      deps.log.warn('github-app secret {name}: could not rewrite its value file: {error}', {
        name: secret.name,
        error: getErrorMessage(error),
      });
    }
  }
}

// An oauth secret's state parses as an old github-app file too, so a file no row names, such as
// one kept aside, is taken for a github-app file only when it holds a private key.
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;

function rewriteUnnamedFiles(
  deps: Pick<RewriteDeps, 'files' | 'log'>,
  named: ReadonlySet<string>,
): void {
  const files = deps.files;

  for (const file of files.list()) {
    if (named.has(file)) {
      continue;
    }

    try {
      const text = files.read(file);
      const rewritten = text === null ? null : parseLegacyGithubAppFile(text);

      if (rewritten !== null && PRIVATE_KEY.test(rewritten.privateKey)) {
        files.rewrite(file, formatGithubAppFile(rewritten));
      }
    } catch (error) {
      deps.log.warn('could not rewrite the secret value file {file}: {error}', {
        file,
        error: getErrorMessage(error),
      });
    }
  }
}
