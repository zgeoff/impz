import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { isRefused } from '../core/tables/refused';
import { buildMovingError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import type { Caller, PairedProcedure, ProcedureRegistry } from './types';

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

  const code = value.code;
  const error = errors[code];

  invariant(
    Object.hasOwn(errors, code) && error !== undefined,
    `${procedure.path}: undeclared refusal ${code}`,
  );

  const show = options.refusals.get(code);
  const answer = show === undefined ? value : await show(value, requireCaller(call));

  invariant(
    answer.kind === 'refused' && answer.code === code && typeof answer.message === 'string',
    `${procedure.path}: invalid refusal for ${code}`,
  );

  const access = procedure.declaration.rules.access;
  const field = access.on === 'imp' || access.on === 'grant' ? access.fields[0] : undefined;
  const ref = field !== undefined && isRecord(input) ? input[field] : undefined;

  const wire =
    show === undefined && answer.data === undefined && typeof ref === 'string'
      ? (toImpError(code, ref) ?? answer)
      : answer;

  const schema = error.data;

  if (schema === undefined) {
    invariant(wire.data === undefined, `${procedure.path}: unexpected data for ${code}`);
  } else {
    invariant(schema instanceof z.ZodType, `Unknown data schema for ${code}`);

    const parsed = await schema.safeParseAsync(wire.data);

    invariant(parsed.success, `${procedure.path}: invalid data for ${code}`);
  }

  throw new ImpdError(code, { message: wire.message, data: wire.data });
}

function requireCaller(call: Parameters<PairedProcedure['handle']>[1]): Caller {
  invariant('caller' in call, 'A public procedure cannot tailor a refusal to an unknown caller.');

  return call.caller;
}

// The core knows the ID, but only the procedure knows which reference the caller supplied.
function toImpError(code: string, name: string) {
  if (code === 'NOT_FOUND') {
    return buildNotFoundError('imp', name);
  }

  return code === 'MOVING' ? buildMovingError(name) : null;
}
