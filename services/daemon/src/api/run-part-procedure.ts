import { isRecord } from '@zgeoff/std';
import { isRefused } from '../core/tables/refused';
import { resolveRefusal } from './resolve-refusal';
import type { PairedProcedure, ProcedureRegistry } from './types';

interface ProcedureOptions {
  readonly procedure: PairedProcedure;
  readonly errors: Readonly<Record<string, { readonly data?: unknown } | undefined>>;
  readonly refusals: ProcedureRegistry['refusals'];
}

export async function runPartProcedure(
  options: ProcedureOptions,
  input: unknown,
  call: Parameters<PairedProcedure['handle']>[1],
): Promise<unknown> {
  const procedure = options.procedure;
  const errors = options.errors;

  const value = await procedure.handle(input, call);

  if (!isRefused(value)) {
    return value;
  }

  const access = procedure.declaration.rules.access;
  const field = access.on === 'imp' || access.on === 'grant' ? access.fields[0] : undefined;
  const ref = field !== undefined && isRecord(input) ? input[field] : undefined;

  throw await resolveRefusal(value, {
    path: procedure.path,
    errors,
    refusals: options.refusals,
    caller: 'caller' in call ? call.caller : undefined,
    ref,
  });
}
