import { getErrorMessage } from '@impz/shared';
import { listSecrets } from '../../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { SecretFiles } from '../secrets/secret-files';
import {
  formatGithubAppFile,
  parseGithubAppFile,
  parseLegacyGithubAppFile,
} from './github-app-file';

// An impd that kept the installation token in the value file leaves files that hold one. Each
// is written again as the key and the outcome of the last mint.
export async function rewriteGithubAppFiles(
  db: ImpDatabase,
  files: Pick<SecretFiles, 'read' | 'rewrite' | 'list'>,
): Promise<void> {
  const listed = await listSecrets(db);

  rewriteUnnamedFiles(files, new Set(listed.map((entry) => entry.secret.valueFile)));

  for (const entry of listed) {
    const secret = entry.secret;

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
      getImpdLogger('broker').warning(
        'github-app secret {name}: could not rewrite its value file: {error}',
        { name: secret.name, error: getErrorMessage(error) },
      );
    }
  }
}

// An oauth secret's state parses as an old github-app file too, so a file no row names, such as
// one kept aside, is taken for a github-app file only when it holds a private key.
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;

function rewriteUnnamedFiles(
  files: Pick<SecretFiles, 'read' | 'rewrite' | 'list'>,
  named: ReadonlySet<string>,
): void {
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
      getImpdLogger('broker').warning('could not rewrite the secret value file {file}: {error}', {
        file,
        error: getErrorMessage(error),
      });
    }
  }
}
