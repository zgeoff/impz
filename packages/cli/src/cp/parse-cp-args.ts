import { isImpRef } from '@impz/api';
import { UsageError } from '../cli/usage-error';

export interface CpPlan {
  readonly direction: 'upload' | 'download';
  readonly name: string;
  readonly guestPath: string;
  readonly localPath: string;
}

export function parseCpArgs(source: string, target: string): CpPlan {
  const from = parseGuestSide(source);
  const to = parseGuestSide(target);

  if ((from === null) === (to === null)) {
    throw new UsageError(
      'one side of imp cp is in an imp: impz cp ./dir box:/srv/dir, or impz cp box:/var/log/x .',
    );
  }

  const guest = from ?? to;

  if (guest === null || guest.path === '') {
    throw new UsageError('name a path in the imp: box:/srv/dir, or box:dir in its home');
  }

  return from === null
    ? { direction: 'upload', name: guest.name, guestPath: guest.path, localPath: source }
    : { direction: 'download', name: guest.name, guestPath: guest.path, localPath: target };
}

interface GuestSide {
  readonly name: string;
  readonly path: string;
}

function parseGuestSide(spec: string): GuestSide | null {
  const colon = spec.indexOf(':');

  if (colon <= 0) {
    return null;
  }

  // an imp ID, a name or project/name, so a local path with a colon in a deeper folder stays local
  const name = spec.slice(0, colon);
  const path = spec.slice(colon + 1);

  return isImpRef(name) ? { name, path } : null;
}
