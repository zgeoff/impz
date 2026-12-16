import type { CheckOutcome } from '../types';
import { collectFailures, splitUnknown } from '../values';
import type { Props } from '../values';
import { TokenInputsSchema } from './token-inputs-schema';

export function checkToken(_olds: Props, news: Props): CheckOutcome {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const parsed = TokenInputsSchema.safeParse(known);

  return {
    inputs: news,
    failures: parsed.success ? [] : collectFailures(parsed.error, unknownKeys),
  };
}
