import { CREATE_STAGE_PREFIX, FETCH_STAGE_PREFIX } from './constants';

// An operation's ID is a UUID of hyphenated hex, so its fixed shape ends it inside a key.
const OPERATION_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const CREATE_STAGE = new RegExp(`^${CREATE_STAGE_PREFIX}(${OPERATION_ID})$`, 'u');

// A fetch that receives a zfs-stream stages it in a dataset named by the bare prefix, with no
// artifact's ID after the last dash.
const FETCH_STAGE = new RegExp(
  `^${FETCH_STAGE_PREFIX}(${OPERATION_ID})-(?:[A-Za-z0-9][A-Za-z0-9-]*)?$`,
  'u',
);

// A key that is not an operation's staging returns null.
export function parseStageKey(key: string): { readonly operationId: string } | null {
  const operationId = (CREATE_STAGE.exec(key) ?? FETCH_STAGE.exec(key))?.[1];

  return operationId === undefined ? null : { operationId };
}
