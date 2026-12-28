import type { DurableTransaction } from '../durable-tables';
import { appendEvent } from '../events/append-event';
import type { JsonValue } from '../json-value';
import { toCanonicalJson } from '../to-canonical-json';
import type { OperationDefinition } from './define-operation';
import { readRetryOutcome } from './read-retry-outcome';
import type { OperationIdSource } from './types';

export interface OperationInput<TParams extends JsonValue> {
  readonly params: TParams;
  readonly principal: string;
  readonly targetId: string | null;
  readonly parentId: string | null;

  // Keep the child's identity in the parent's own record, even after retention removes the child.
  readonly parentStep?: { readonly name: string; readonly record: JsonValue };
  readonly retryKey: string | null;

  // What the caller's own transaction claims for the operation. The first step's undo gets it, even
  // when the operation ends before that step starts.
  readonly undoRecord?: JsonValue;
}

export interface QueueOutcome {
  readonly kind: 'queued' | 'existing' | 'conflict';
  readonly operationId: string;
}

export async function queueOperation<TParams extends JsonValue, TTrx>(
  trx: DurableTransaction,
  definition: OperationDefinition<TParams, TTrx>,
  input: OperationInput<TParams> & { readonly now: number },
  ids: OperationIdSource,
): Promise<QueueOutcome> {
  const holder =
    input.retryKey === null
      ? null
      : await readRetryOutcome(trx, {
          retryKey: input.retryKey,
          kind: definition.kind,
          params: input.params,
          targetId: input.targetId,
          principal: input.principal,
          now: input.now,
        });

  if (holder !== null) {
    if (holder.kind !== 'expired') {
      return { kind: holder.kind, operationId: holder.operationId };
    }

    await trx
      .updateTable('operations')
      .set({ retry_key: null })
      .where('id', '=', holder.operationId)
      .execute();
  }

  const operationId = await insertOperation(
    trx,
    definition,
    { ...input, params: toCanonicalJson(input.params) },
    ids,
  );

  if (input.parentStep !== undefined) {
    const step = input.parentStep;

    if (input.parentId === null) {
      throw new Error('a child must name its parent');
    }

    await trx
      .updateTable('operation_steps')
      .set({ undo_record: JSON.stringify({ childId: operationId, record: step.record }) })
      .where('operation_id', '=', input.parentId)
      .where('name', '=', step.name)
      .returning('position')
      .executeTakeFirstOrThrow();
  }

  return { kind: 'queued', operationId };
}

async function insertOperation<TParams extends JsonValue, TTrx>(
  trx: DurableTransaction,
  definition: OperationDefinition<TParams, TTrx>,
  input: Omit<OperationInput<TParams>, 'params'> & {
    readonly params: string;
    readonly now: number;
  },
  ids: OperationIdSource,
): Promise<string> {
  const id = ids.next(input.now);

  await trx
    .insertInto('operations')
    .values({
      id,
      kind: definition.kind,
      target_id: input.targetId,
      parent_id: input.parentId,
      principal: input.principal,
      retry_key: input.retryKey,
      params: input.params,
      state: 'queued',
      current_step: null,
      final_step: definition.steps.find((step) => step.kind === 'final')?.name ?? null,
      result: null,
      error_code: null,
      error_message: null,
      ending: null,
      cancel_requested: 0,
      revision: 0,
      created_at: input.now,
      started_at: null,
      ended_at: null,
    })
    .execute();

  await trx
    .insertInto('operation_steps')
    .values(
      definition.steps.map((step, position) => ({
        operation_id: id,
        position,
        name: step.name,
        state: 'queued' as const,
        started_at: null,
        ended_at: null,
        error_code: null,
        error_message: null,
        undo_record:
          position === 0 && input.undoRecord !== undefined
            ? JSON.stringify(input.undoRecord)
            : null,
        undone_at: null,
      })),
    )
    .execute();

  await appendEvent(trx, {
    at: input.now,
    kind: 'operation.queued',
    targetId: input.targetId,
    operationId: id,
    payload: { kind: definition.kind },
  });

  return id;
}
