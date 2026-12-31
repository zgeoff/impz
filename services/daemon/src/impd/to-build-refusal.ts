import { callerContract } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { ImpdError } from '../platform/errors/impd-error';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import { makeDeclaredRefusal } from './make-declared-refusal';

const toDeclaredRefusal = makeDeclaredRefusal(callerContract.images.build['~orpc'].errorMap);

// The services that a build calls throw a refusal, and a feature returns one. Throws any error
// again that is no refusal which a build declares. A write can find the disk full although its room
// was held, because other programs write to that disk too.
export function toBuildRefusal(error: unknown): Refused {
  return !(error instanceof ImpdError) && isRoomFailure(error)
    ? buildRefused('DISK_FULL', `no room left on the disk: ${getErrorMessage(error)}`)
    : toDeclaredRefusal(error);
}
