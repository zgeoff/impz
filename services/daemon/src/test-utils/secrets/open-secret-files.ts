import { writeFileDurably } from '../../platform/process/write-file-durably';
import { createSecretFiles } from '../../services/secrets-and-grants/secrets/secret-files';

// The value files in a test's data folder, written to the disk as impd writes them.
export function openSecretFiles(dataDir: string) {
  return createSecretFiles(dataDir, writeFileDurably);
}
