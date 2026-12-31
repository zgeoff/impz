import { getErrorMessage } from '@impz/shared';
import { buildBackoffMs } from '../../../platform/process/build-backoff-ms';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';

const MAX_BUILD_FAILURES = 3;
const BUILD_RETRY_MS = 60_000;

export class BuildRefusedError extends Error {
  override name = 'BuildRefusedError';
}

interface KeyRecord {
  misses: number;
  buildFailures: number;
  restoreFailures: number;
  retryAt: number;
  isOff: boolean;
}

export interface TemplateRecords {
  readonly getRecord: (key: string) => KeyRecord;
  readonly setBuildFailed: (key: string, error: unknown) => void;
}

// what impd has seen of each template key: its misses, its failures and when it may build again
export function createTemplateRecords(now: () => number): TemplateRecords {
  const records = new Map<string, KeyRecord>();

  const getRecord = (key: string): KeyRecord => {
    const found = records.get(key);

    if (found !== undefined) {
      return found;
    }

    const record = { misses: 0, buildFailures: 0, restoreFailures: 0, retryAt: 0, isOff: false };

    records.set(key, record);

    return record;
  };

  const setBuildFailed = (key: string, error: unknown): void => {
    const record = getRecord(key);

    if (error instanceof BuildRefusedError) {
      record.retryAt = now() + BUILD_RETRY_MS;

      getImpdLogger('boot').warning(
        'boot template {key} build refused (next try in {retryS}s): {message}',
        { key: key.slice(0, 12), retryS: String(BUILD_RETRY_MS / 1000), message: error.message },
      );

      return;
    }

    record.buildFailures += 1;

    record.retryAt =
      now() +
      buildBackoffMs(record.buildFailures, {
        baseMs: BUILD_RETRY_MS,
        capMs: Number.POSITIVE_INFINITY,
      });

    record.isOff = record.buildFailures >= MAX_BUILD_FAILURES;

    const next = record.isOff
      ? 'off until impd restarts'
      : `next try in ${String(Math.round((record.retryAt - now()) / 1000))}s`;

    getImpdLogger('boot').warning('boot template {key} build failed ({next}): {error}', {
      key: key.slice(0, 12),
      next,
      error: getErrorMessage(error),
    });
  };

  return { getRecord, setBuildFailed };
}
