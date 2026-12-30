import invariant from 'tiny-invariant';
import type { MoveHeader } from './move-header';
import { parseSetHeader } from './parse-set-header';

// the header of a fetched set that has passed its check already
export function requireParsedHeader(
  annotations: Readonly<Record<string, string>>,
  isWarm: boolean,
): MoveHeader {
  const parsed = parseSetHeader(annotations, isWarm);

  invariant('header' in parsed, 'a checked set has a header');

  return parsed.header;
}
