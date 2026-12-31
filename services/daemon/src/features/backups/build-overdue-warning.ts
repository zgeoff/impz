import type { BackupProgress } from './types';

// So one failed run warns nobody
const OVERDUE_INTERVALS = 2;

// Anyone who reaches /health reads this, so it leaves out the error, which can name the storage.
export function buildOverdueWarning(progress: Readonly<BackupProgress>, nowMs: number) {
  if (nowMs - progress.lastSuccessMs < OVERDUE_INTERVALS * progress.intervalMs) {
    return null;
  }

  const code = progress.failure?.code ?? null;
  const failed = code === null ? '' : `; the last run failed with ${code}`;

  return {
    code: 'BACKUP_OVERDUE',
    message: `BACKUP_OVERDUE: no backup has worked for ${String(OVERDUE_INTERVALS)} intervals${failed}; the daemon log says why`,
  };
}
