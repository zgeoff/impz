import { isRecord } from '@zgeoff/std';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { isEventStream } from './is-event-stream';
import { resolveRefusal } from './resolve-refusal';
import { toRefusalError } from './to-refusal-error';
import type { PairedProcedure, PartCaller, ProcedureRegistry } from './types';
import { withStreamRefusal } from './with-stream-refusal';

interface ProcedureOptions {
  readonly procedure: PairedProcedure;
  readonly errors: Readonly<Record<string, { readonly data?: unknown } | undefined>>;
  readonly refusals: ProcedureRegistry['refusals'];
  readonly showRefusal: Parameters<typeof resolveRefusal>[1]['showRefusal'];

  // the caller as its credential stands now, or the refusal of one that has ended
  readonly readCaller: (caller: PartCaller) => Promise<PartCaller | Refused>;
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

  const resolveError = async (refused: Refused) => {
    const asked = 'caller' in call ? call.caller : undefined;

    // A part words its own refusal by what the caller may see, and the work before the refusal can
    // outlast the caller's credential.
    const caller =
      asked !== undefined && options.refusals.has(refused.code)
        ? await options.readCaller(asked)
        : asked;

    return isRefused(caller)
      ? toRefusalError(caller)
      : resolveRefusal(refused, {
          path: procedure.path,
          errors,
          refusals: options.refusals,
          caller,
          showRefusal: options.showRefusal,
          ref,
        });
  };

  const value = await procedure.handle(input, call);

  if (isRefused(value)) {
    throw await resolveError(value);
  }

  return isEventStream(value) ? withStreamRefusal(value, resolveError) : value;
}
