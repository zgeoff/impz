import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { parseOperationPrincipal } from '../platform/principal/parse-operation-principal';
import { parseRetryKey } from '../platform/principal/parse-retry-key';

export function toApiOperation(operation: Readonly<Operation>): ApiOperation {
  return {
    id: operation.id,
    kind: operation.kind,
    impId: operation.targetId,
    parentId: operation.parentId,
    principal: parseOperationPrincipal(operation.principal),
    retryKey: operation.retryKey === null ? null : parseRetryKey(operation.retryKey),
    state: operation.state,
    currentStep: operation.currentStep,
    steps: operation.steps.map((step) => ({
      name: step.name,
      state: step.state,
      ...(step.startedAt !== null && { startedAt: new Date(step.startedAt) }),
      ...(step.endedAt !== null && { endedAt: new Date(step.endedAt) }),
      ...(step.error !== null && { error: step.error }),
    })),
    result: z.json().parse(operation.result),
    error: operation.error,
    cancelRequested: operation.cancelRequested,
    revision: operation.revision,
    createdAt: new Date(operation.createdAt),
    startedAt: operation.startedAt === null ? null : new Date(operation.startedAt),
    endedAt: operation.endedAt === null ? null : new Date(operation.endedAt),
  };
}
