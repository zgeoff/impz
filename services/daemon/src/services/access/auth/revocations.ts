import type { Principal } from '../../../platform/caller/types';

export interface Revocations {
  readonly readSignal: (id: string | null) => AbortSignal | null;
  readonly revoke: (id: string) => void;
  readonly end: (id: string) => void;

  readonly isRevoked: (id: string) => boolean;
}

export function createRevocations(): Revocations {
  const controllers = new Map<string, AbortController>();
  const revoked = new Set<string>();

  const end = (id: string) => {
    const previous = controllers.get(id);

    controllers.delete(id);
    previous?.abort();
  };

  return {
    readSignal: (id) => {
      if (id === null) {
        return null;
      }

      if (revoked.has(id)) {
        return AbortSignal.abort();
      }

      const existing = controllers.get(id);

      if (existing !== undefined) {
        return existing.signal;
      }

      const controller = new AbortController();

      controllers.set(id, controller);

      return controller.signal;
    },
    revoke: (id) => {
      revoked.add(id);

      end(id);
    },
    end,
    isRevoked: (id) => revoked.has(id),
  };
}

export function isCallerLive(
  revocations: Pick<Revocations, 'isRevoked'>,
  principal: Readonly<Pick<Principal, 'revokedBy'>>,
): boolean {
  return principal.revokedBy.every((id) => !revocations.isRevoked(id));
}
