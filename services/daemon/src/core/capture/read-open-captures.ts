import { readOpenOperations } from '@impz/durable';
import type { DurableQueries, Operation } from '@impz/durable';
import { isRecord } from '@zgeoff/std';

export const CAPTURE_KIND = 'files.capture';

export function readOpenCaptures(db: DurableQueries) {
  return readOpenOperations(db, { kind: CAPTURE_KIND });
}

// whether the capture is a step of another call, which answers for it
export function isHiddenCapture(operation: Readonly<Pick<Operation, 'kind' | 'params'>>): boolean {
  return (
    operation.kind === CAPTURE_KIND &&
    isRecord(operation.params) &&
    operation.params['isHidden'] === true
  );
}

export function isCheckpointCapture(
  operation: Readonly<Pick<Operation, 'kind' | 'params'>>,
): boolean {
  return (
    operation.kind === CAPTURE_KIND &&
    isRecord(operation.params) &&
    operation.params['kind'] === 'checkpoint'
  );
}

// Earlier backup captures stored the source imp as their target.
export function isBackupCapture(operation: Readonly<Pick<Operation, 'kind' | 'params'>>): boolean {
  return (
    operation.kind === CAPTURE_KIND &&
    isRecord(operation.params) &&
    operation.params['kind'] === 'backup'
  );
}
