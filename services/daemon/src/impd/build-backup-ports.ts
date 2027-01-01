import type { GuestArch } from '@impz/api';
import { exportImp } from '../core/definition/export-imp';
import { parseCopy } from '../core/definition/parse-copy';
import { writeFileDurably } from '../platform/process/write-file-durably';
import { buildDigestTag } from '../vm/storage/build-digest-tag';
import { BACKUP_TREE, buildBackupPaths } from '../vm/storage/build-imp-paths';
import { writeChangedBlocks } from '../vm/storage/write-changed-blocks';
import { buildImpdLog } from './build-impd-log';
import type { BackupPorts } from './create-parts';
import { findNameRefusal } from './find-name-refusal';
import { readImpdErrorCode } from './read-impd-error-code';

interface BackupPortsDeps {
  readonly dataDir: string;
  readonly guestArch: GuestArch;
}

// What this host does for backups besides its imps
export function buildBackupPorts(deps: BackupPortsDeps): BackupPorts {
  return {
    paths: buildBackupPaths(deps.dataDir),
    layout: BACKUP_TREE,
    guestArch: deps.guestArch,
    copies: {
      exportCopy: (definition, parts, left) => exportImp('kept', definition, parts, left),
      parseCopy: (json) => parseCopy('kept', { json }),
      parseLegacyCopy: (imp, imageName) => parseCopy('kept', { imp, imageName }),
    },
    findNameRefusal,
    buildLog: (impName) => buildImpdLog('backup', impName),
    readErrorCode: readImpdErrorCode,
    buildDigestTag,
    writeFileDurably,
    writeChangedBlocks,
  };
}
