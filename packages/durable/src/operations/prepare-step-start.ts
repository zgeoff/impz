import type { RunnableStep } from './define-operation';
import type { Operation } from './read-operation';

export type PreparedStepStart<TTrx> =
  | { readonly kind: 'ready'; readonly write: ((trx: TTrx) => Promise<void>) | undefined }
  | { readonly kind: 'failed'; readonly error: unknown };

// runs the step's start before the commit that moves the step to running, so a throw there
// commits nothing
export async function prepareStepStart<TTrx>(
  operation: Operation,
  runnable: RunnableStep<TTrx>,
): Promise<PreparedStepStart<TTrx>> {
  try {
    const write = await runnable.start?.({
      operationId: operation.id,
      targetId: operation.targetId,
      params: operation.params,
    });

    return { kind: 'ready', write };
  } catch (error) {
    return { kind: 'failed', error };
  }
}
