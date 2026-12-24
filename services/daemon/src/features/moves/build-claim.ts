import { match } from 'ts-pattern';
import type { Claim, Claims } from '../../core/types';

const RETRY_AFTER_S = 30;

type ClaimStage = 'leaving' | 'gone' | 'arriving';

// The claim that a move has on its imp. The ticket is in the token, so a restart finds it.
export function buildClaim(claims: Claims, stage: ClaimStage, ticket: string, name: string): Claim {
  const message = match(stage)
    .with(
      'leaving',
      () => `${name} is moving to another host; try again in ${String(RETRY_AFTER_S)} s`,
    )
    .with('gone', () => `${name} has moved to another host`)
    .with('arriving', () => `${name} is on its way from another host`)
    .exhaustive();

  return {
    token: claims.buildToken(`${stage}/${ticket}`),
    refusal: { code: 'MOVING', message, data: { retryAfterS: RETRY_AFTER_S } },
    ownerMay: stage === 'gone' ? 'remove' : 'keep',
    isHidden: stage !== 'leaving',
  };
}
