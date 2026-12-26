import type { CheckOutcome } from '../types';
import { collectFailures, splitUnknown } from '../values';
import type { Props } from '../values';
import { TokenInputsSchema } from './token-inputs-schema';

export function checkToken(_olds: Props, news: Props): CheckOutcome {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const parsed = TokenInputsSchema.safeParse(known);
  const failures = parsed.success ? [] : collectFailures(parsed.error, unknownKeys);

  if (news['grants'] === undefined) {
    if (news['scope'] === undefined) {
      failures.push({ property: 'scope', reason: 'set scope or grants' });
    }
  } else if (news['scope'] !== undefined || news['imps'] !== undefined) {
    failures.push({ property: 'grants', reason: 'omit scope and imps when setting grants' });
  }

  return {
    inputs: news,
    failures,
  };
}
