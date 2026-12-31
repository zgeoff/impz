import { callerContract } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';
import { isRoomFailure } from '../vm/storage/is-room-failure';

const DECLARED = new Map<string, z.ZodType | null>(
  Object.entries(callerContract.images.build['~orpc'].errorMap).map(([code, declared]) => [
    code,
    'data' in declared && declared.data instanceof z.ZodType ? declared.data : null,
  ]),
);

const DataSchema = z.json().optional();

// The services that a build calls throw a refusal, and a feature returns one. Throws any error
// again that is no refusal which a build declares. A write can find the disk full although its room
// was held, because other programs write to that disk too.
export function toBuildRefusal(error: unknown): Refused {
  if (!(error instanceof ImpdError)) {
    if (isRoomFailure(error)) {
      return buildRefused('DISK_FULL', `no room left on the disk: ${getErrorMessage(error)}`);
    }

    throw error;
  }

  const code = String(error.code);
  const schema = DECLARED.get(code);
  const data = DataSchema.safeParse(error.data);

  if (schema === undefined || !data.success || !hasDeclaredData(schema, data.data)) {
    throw error;
  }

  return buildRefused(code, error.message, data.data);
}

function hasDeclaredData(schema: z.ZodType | null, data: unknown): boolean {
  return schema === null ? data === undefined : schema.safeParse(data).success;
}
