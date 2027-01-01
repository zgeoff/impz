import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { isBackupCapture } from '../core/capture/read-open-captures';
import { parseOperationPrincipal } from '../core/events/parse-operation-principal';
import { parseRetryKey } from '../core/events/parse-retry-key';

export function toApiOperation(
  operation: Readonly<Operation>,
  parked: { readonly why: string } | null,
  kind: 'create' | 'restore' | 'host' | 'other',
): ApiOperation {
  const isCreate = kind === 'create';
  const error = kind === 'restore' ? toRestoreError(operation.error) : operation.error;

  return {
    id: operation.id,
    kind: operation.kind,
    impId: isBackupCapture(operation) ? null : operation.targetId,
    parentId: operation.parentId,
    principal: parseOperationPrincipal(operation.principal),
    retryKey: !isCreate || operation.retryKey === null ? null : parseRetryKey(operation.retryKey),
    state: parked === null ? operation.state : 'parked',
    ...(parked !== null && { parked }),
    currentStep: operation.currentStep,
    steps: operation.steps.map((step) => ({
      name: step.name,
      state: step.state,
      ...(step.startedAt !== null && { startedAt: new Date(step.startedAt) }),
      ...(step.endedAt !== null && { endedAt: new Date(step.endedAt) }),
      ...(isCreate && step.error !== null && { error: step.error }),
    })),
    result: isCreate || kind === 'host' ? z.json().parse(operation.result) : null,
    error: parked === null ? error : { code: 'PARKED', message: parked.why },
    cancelRequested: operation.cancelRequested,
    revision: operation.revision,
    createdAt: new Date(operation.createdAt),
    startedAt: operation.startedAt === null ? null : new Date(operation.startedAt),
    endedAt: operation.endedAt === null ? null : new Date(operation.endedAt),
  };
}

function toRestoreError(error: Operation['error']) {
  if (error === null) {
    return null;
  }

  return {
    code: error.code,
    message: error.code === 'cancelled' ? 'The restore was cancelled.' : 'The restore failed.',
  };
}
