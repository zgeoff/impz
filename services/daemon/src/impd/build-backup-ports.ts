import type { GuestArch } from '@impz/api';
import { writeFileDurably } from '../platform/process/write-file-durably';
import { buildDigestTag } from '../vm/storage/build-digest-tag';
import { BACKUP_TREE, buildBackupPaths } from '../vm/storage/build-imp-paths';
import { writeChangedBlocks } from '../vm/storage/write-changed-blocks';
import { buildImpdLog } from './build-impd-log';
import { readImpdErrorCode } from './read-impd-error-code';

interface BackupPortsDeps {
  readonly dataDir: string;
  readonly guestArch: GuestArch;
}

// What this host does for backups besides its imps
export function buildBackupPorts(deps: BackupPortsDeps) {
  return {
    paths: buildBackupPaths(deps.dataDir),
    layout: BACKUP_TREE,
    guestArch: deps.guestArch,
    buildLog: (impName?: string) => buildImpdLog('backup', impName),
    readErrorCode: readImpdErrorCode,
    buildDigestTag,
    writeFileDurably,
    writeChangedBlocks,
  };
}
