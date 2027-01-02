import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildNotFoundError } from '../core/errors/build-not-found-error';
import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';
import { MOVING_RETRY_AFTER_S } from './constants';
import type { PartCaller, ProcedureRegistry } from './types';

interface RefusalOptions {
  readonly path: string;
  readonly errors: Readonly<Record<string, { readonly data?: unknown } | undefined>>;
  readonly refusals: ProcedureRegistry['refusals'];
  readonly caller: PartCaller | undefined;

  // puts a refusal that no part tailors into the words that this caller may read
  readonly showRefusal: (refused: Refused, caller: PartCaller) => Refused;
  readonly ref?: unknown;
}

export async function resolveRefusal(refused: Refused, options: RefusalOptions) {
  const errors = options.errors;
  const ref = options.ref;
  const code = refused.code;
  const error = errors[code];

  invariant(
    Object.hasOwn(errors, code) && error !== undefined,
    `${options.path}: undeclared refusal ${code}`,
  );

  const show = options.refusals.get(code);
  const caller = options.caller;

  invariant(
    show === undefined || caller !== undefined,
    'A public procedure cannot tailor a refusal to an unknown caller.',
  );

  const tailor = show ?? options.showRefusal;
  const answer = caller === undefined ? refused : await tailor(refused, caller);

  invariant(
    answer.kind === 'refused' && answer.code === code && typeof answer.message === 'string',
    `${options.path}: invalid refusal for ${code}`,
  );

  const wire =
    show === undefined && answer.data === undefined && typeof ref === 'string'
      ? (toImpError(code, ref) ?? answer)
      : answer;

  const schema = error.data;

  if (schema === undefined) {
    invariant(wire.data === undefined, `${options.path}: unexpected data for ${code}`);
  } else {
    invariant(schema instanceof z.ZodType, `Unknown data schema for ${code}`);

    const parsed = await schema.safeParseAsync(wire.data);

    invariant(parsed.success, `${options.path}: invalid data for ${code}`);
  }

  return new ImpdError(code, { message: wire.message, data: wire.data });
}

// The core knows the ID, but only the procedure knows which reference the caller supplied.
function toImpError(code: string, name: string) {
  if (code === 'NOT_FOUND') {
    return buildNotFoundError('imp', name);
  }

  return code === 'MOVING' ? buildMovingError(name) : null;
}

function buildMovingError(name: string): ImpdError {
  return new ImpdError('MOVING', {
    message: `${name} is moving between hosts; try again in ${String(MOVING_RETRY_AFTER_S)} s`,
    data: { retryAfterS: MOVING_RETRY_AFTER_S },
  });
}
