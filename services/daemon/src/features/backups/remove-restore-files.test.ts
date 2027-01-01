import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildImpdLog } from '../../impd/build-impd-log';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import { removeRestoreFiles } from './remove-restore-files';

test('it removes what a restore had downloaded, and nothing else of the backups', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'impd-restore-files-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const paths = buildBackupPaths(dataDir);

  mkdirSync(join(paths.restoreDir, 'run'), { recursive: true });
  writeFileSync(join(paths.restoreDir, 'run', 'rootfs.ext4'), 'half a disk');
  writeFileSync(paths.state, '{}');
  removeRestoreFiles(paths.restoreDir, buildImpdLog('backup'));

  expect([existsSync(paths.restoreDir), existsSync(paths.state)]).toStrictEqual([false, true]);
});
