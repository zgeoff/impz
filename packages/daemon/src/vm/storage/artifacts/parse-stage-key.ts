import { CREATE_STAGE_PREFIX, FETCH_STAGE_PREFIX } from './constants';

// An operation ID is hex with no hyphen, so the first hyphen after a prefix ends it.
// A key that is not an operation's staging returns null.
export function parseStageKey(key: string): { readonly operationId: string } | null {
  for (const prefix of [CREATE_STAGE_PREFIX, FETCH_STAGE_PREFIX]) {
    if (key.startsWith(prefix)) {
      const [operationId, ...rest] = key.slice(prefix.length).split('-');
      const isFetchWithArtifact = prefix === FETCH_STAGE_PREFIX && rest.join('-') !== '';
      const isCreateAlone = prefix === CREATE_STAGE_PREFIX && rest.length === 0;

      return operationId !== undefined &&
        operationId !== '' &&
        (isFetchWithArtifact || isCreateAlone)
        ? { operationId }
        : null;
    }
  }

  return null;
}
