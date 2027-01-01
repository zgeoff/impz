import type { Claim, ClaimToken } from '@impz/daemon/host/core/claim';
import { buildRefused } from '@impz/daemon/host/core/refused';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';

// where a move stands for the imp it claimed, on the host that holds the claim
export type MoveState = 'sending' | 'receiving' | 'moved';

type Mark = MoveState | 'builder';

export function buildSeedClaim(id: string, name: string, mark: Mark, ticketId?: string): Claim {
  const row = buildSeedClaimColumns(id, name, mark, ticketId);

  return {
    token: toTagged<ClaimToken>(JSON.stringify([row.claim_feature, row.claim_key])),
    ownerMay: row.claim_owner_may,
    isHidden: row.claim_hidden === 1,
    refusal: buildSeedRefusal(name, mark),
  };
}

export function buildSeedClaimColumns(
  id: string,
  name: string,
  mark: Mark,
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

  const ownerMay = mark === 'moved' ? 'remove' : 'keep';

  return {
    claim_feature: mark === 'builder' ? 'images' : 'moves',
    claim_key: keys[mark],
    claim_owner_may: mark === 'builder' ? 'run' : ownerMay,
    claim_hidden: Number(mark !== 'sending'),
    claim_refusal: JSON.stringify(buildSeedRefusal(name, mark)),
  };
}

function buildSeedRefusal(name: string, mark: Mark) {
  return match(mark)
    .with('builder', () =>
      buildRefused(
        'PRECONDITION_FAILED',
        `${name} is an image builder that impd made for one build; impd removes it when the build ends`,
      ),
    )
    .with('sending', () =>
      buildRefused('MOVING', `${name} is moving between hosts; try again in 30 s`, {
        retryAfterS: 30,
      }),
    )
    .with('receiving', () =>
      buildRefused('ARRIVING', `${name} is arriving from another host`, { name }),
    )
    .with('moved', () =>
      buildRefused('MOVED', 'Another host owns this imp. Use the destination host.', { name }),
    )
    .exhaustive();
}
