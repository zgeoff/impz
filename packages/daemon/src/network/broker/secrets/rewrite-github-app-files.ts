import { getErrorMessage } from '@impz/shared';
import { listSecrets } from '../../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import {
  formatGithubAppFile,
  parseGithubAppFile,
  parseLegacyGithubAppFile,
} from './github-app-file';
import type { SecretFiles } from './secret-files';

// An impd that kept the installation token in the value file leaves files that hold one. Each
// is written again as the key and the outcome of the last mint.
export async function rewriteGithubAppFiles(
  db: ImpDatabase,
  files: Pick<SecretFiles, 'read' | 'rewrite'>,
): Promise<void> {
  const listed = await listSecrets(db);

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
