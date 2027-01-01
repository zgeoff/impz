import type { Claim, ClaimToken } from '@impz/daemon/host/core/claim';
import { buildRefused } from '@impz/daemon/host/core/refused';
import type { MoveState } from '@impz/daemon/host/platform/db/to-move-claim';
import { toTagged } from '@zgeoff/std';

export function buildSeedClaim(
  id: string,
  name: string,
  mark: MoveState | 'builder',
  ticketId?: string,
): Claim {
  const row = buildSeedClaimColumns(id, name, mark, ticketId);

  return {
    token: toTagged<ClaimToken>(JSON.stringify([row.claim_feature, row.claim_key])),
    ownerMay: row.claim_owner_may,
    isHidden: row.claim_hidden === 1,
    refusal:
      mark === 'builder'
        ? buildRefused(
            'PRECONDITION_FAILED',
            `${name} is an image builder that impd made for one build; impd removes it when the build ends`,
          )
        : buildRefused('MOVING', `${name} is moving between hosts; try again in 30 s`, {
            retryAfterS: 30,
          }),
  };
}

export function buildSeedClaimColumns(
  id: string,
  name: string,
  mark: MoveState | 'builder',
  ticketId?: string,
): {
  readonly claim_feature: string;
  readonly claim_key: string;
  readonly claim_owner_may: 'run' | 'keep' | 'remove';
  readonly claim_hidden: number;
  readonly claim_refusal: string;
} {
  const keys = {
    builder: `builder/${id}`,
    sending: `leaving/${ticketId ?? 'seed'}`,
    receiving: `arriving/${ticketId ?? 'seed'}`,
    moved: `gone/${ticketId ?? 'seed'}`,
  };

  const refusal =
    mark === 'builder'
      ? buildRefused(
          'PRECONDITION_FAILED',
          `${name} is an image builder that impd made for one build; impd removes it when the build ends`,
        )
      : buildRefused('MOVING', `${name} is moving between hosts; try again in 30 s`, {
          retryAfterS: 30,
        });

  const ownerMay = mark === 'moved' ? 'remove' : 'keep';

  return {
    claim_feature: mark === 'builder' ? 'images' : 'moves',
    claim_key: keys[mark],
    claim_owner_may: mark === 'builder' ? 'run' : ownerMay,
    claim_hidden: Number(mark !== 'sending'),
    claim_refusal: JSON.stringify(refusal),
  };
}
