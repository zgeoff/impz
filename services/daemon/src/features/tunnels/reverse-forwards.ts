import type { Caller } from '../../api/types';
import type { TunnelChannels } from './tunnel-channels';

export interface ReverseForwards {
  readonly register: (listener: string, impId: string, owner: string) => () => void;
  readonly tryAccept: (
    listener: string,
    impId: string,
    owner: string | null,
  ) => { readonly release: () => void } | { readonly refused: 'unknown' | 'full' };
  readonly isFull: (listener: string) => boolean;
}

// A tagged tailnet node can have the same display name as an earlier node.
export function buildTunnelOwner(
  principal: Pick<Caller['principal'], 'id' | 'credentialId' | 'kind' | 'canOwn'>,
): string | null {
  if (principal.kind === 'tailnet' && !principal.canOwn) {
    return null;
  }

  return JSON.stringify([principal.id.iss, principal.id.sub, principal.credentialId]);
}

interface ForwardEntry {
  readonly impId: string;
  readonly owner: string;
}

export function createReverseForwards(
  channels: TunnelChannels,
  max = channels.maxRelays,
): ReverseForwards {
  const entries = new Map<string, ForwardEntry>();

  const relays = channels.createCountedLimit(max);

  return {
    register: (listener, impId, owner) => {
      entries.set(listener, { impId, owner });

      return () => {
        entries.delete(listener);
      };
    },
    tryAccept: (listener, impId, owner) => {
      const entry = entries.get(listener);

      if (entry?.impId !== impId || entry.owner !== owner) {
        return { refused: 'unknown' };
      }

      const release = relays.tryClaim(listener);

      return release === null ? { refused: 'full' } : { release };
    },
    isFull: relays.isFull,
  };
}
