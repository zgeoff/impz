import type { EvictableImage } from '../../../platform/db/list-evictable-images';

interface EvictionState {
  readonly images: readonly EvictableImage[];
  readonly keptNames: ReadonlySet<string>;
  readonly now: number;
}

// A restore or a move picks its image well before it writes the imp's row, so an image used this
// recently may be about to gain an imp. A caller's create records its use only with that row.
const RECENT_USE_MS = 3_600_000;

// The image to drop next: the one used longest ago, among those that are not kept by name and were
// not used just now.
export function pickEvictedImage(state: Readonly<EvictionState>): EvictableImage | null {
  const candidates = state.images
    .filter(
      (image) =>
        state.now - image.lastUsedAt >= RECENT_USE_MS &&
        !image.names.some((name) => state.keptNames.has(name)),
    )
    .toSorted(
      (left, right) =>
        left.lastUsedAt - right.lastUsedAt ||
        (left.names[0] ?? '').localeCompare(right.names[0] ?? ''),
    );

  return candidates[0] ?? null;
}
