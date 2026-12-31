import type { RepoPin } from '../../../platform/db/types';

export function formatRepoPins(pins: readonly RepoPin[] | null | undefined): string | null {
  return pins === null || pins === undefined
    ? null
    : JSON.stringify(pins.map((pin) => [pin.name, pin.id]));
}
