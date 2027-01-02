import { isRecord } from '@zgeoff/std';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { isEventStream } from './is-event-stream';
import { resolveRefusal } from './resolve-refusal';
import type { PairedProcedure, ProcedureRegistry } from './types';
import { withStreamRefusal } from './with-stream-refusal';

interface ProcedureOptions {
  readonly procedure: PairedProcedure;
  readonly errors: Readonly<Record<string, { readonly data?: unknown } | undefined>>;
  readonly refusals: ProcedureRegistry['refusals'];
  readonly showRefusal: Parameters<typeof resolveRefusal>[1]['showRefusal'];
}

export async function runPartProcedure(
  options: ProcedureOptions,
  input: unknown,
  call: Parameters<PairedProcedure['handle']>[1],
): Promise<unknown> {
  const procedure = options.procedure;
  const errors = options.errors;
  const access = procedure.declaration.rules.access;
  const field = access.on === 'imp' || access.on === 'grant' ? access.fields[0] : undefined;
  const ref = field !== undefined && isRecord(input) ? input[field] : undefined;

  const toError = (refused: Refused) =>
    resolveRefusal(refused, {
      path: procedure.path,
      errors,
      refusals: options.refusals,
      caller: 'caller' in call ? call.caller : undefined,
      showRefusal: options.showRefusal,
      ref,
    });

  const value = await procedure.handle(input, call);

  if (isRefused(value)) {
    throw await toError(value);
  }

  return isEventStream(value) ? withStreamRefusal(value, toError) : value;
}
