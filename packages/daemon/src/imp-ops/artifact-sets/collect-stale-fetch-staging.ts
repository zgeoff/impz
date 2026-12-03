import { FETCH_STAGE_PREFIX } from './constants';

// The staged keys of a fetch whose operation no longer runs. A key that does not read as a fetch's
// staging is never this code's to remove.
export function collectStaleFetchStaging(
  keys: readonly string[],
  openOperationIds: ReadonlySet<string>,
): string[] {
  return keys.filter((key) => {
    if (!key.startsWith(FETCH_STAGE_PREFIX)) {
      return false;
    }

    const [operationId] = key.slice(FETCH_STAGE_PREFIX.length).split('-');

    return operationId !== undefined && operationId !== '' && !openOperationIds.has(operationId);
  });
}
