import type { Operation as ApiOperation } from '@impz/api';
import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { CREATE_KIND } from '../imps/imps/create-operation';
import { parseOperationPrincipal } from '../platform/principal/parse-operation-principal';
import { parseRetryKey } from '../platform/principal/parse-retry-key';

export function toApiOperation(
  operation: Readonly<Operation>,
  parked: { readonly why: string } | null = null,
): ApiOperation {
  const isCreate = operation.kind === CREATE_KIND;

  return {
    id: operation.id,
    kind: operation.kind,
    impId: operation.targetId,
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
    result: isCreate ? z.json().parse(operation.result) : null,
    error: parked === null ? operation.error : { code: 'PARKED', message: parked.why },
    cancelRequested: operation.cancelRequested,
    revision: operation.revision,
    createdAt: new Date(operation.createdAt),
    startedAt: operation.startedAt === null ? null : new Date(operation.startedAt),
    endedAt: operation.endedAt === null ? null : new Date(operation.endedAt),
  };
}
