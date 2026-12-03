import { FETCH_STAGE_PREFIX } from '../../vm/storage/artifacts/constants';

// An operation ID is hex with no hyphen, so no operation's prefix starts another's.
export function toFetchStagePrefix(operationId: string): string {
  return `${FETCH_STAGE_PREFIX}${operationId}-`;
}
