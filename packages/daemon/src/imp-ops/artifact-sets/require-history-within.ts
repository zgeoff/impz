import { ArtifactSetError } from './artifact-set-error';

interface DescribedArtifact {
  readonly config: Readonly<{ kind: string; parentDigest: string | null }>;
  readonly layers: readonly Readonly<{ size: number }>[];
}

// Refuses a set whose checkpoint history is not the one the fetch was told of, before any layer is
// staged: at most one history, with no parent and exactly the layers expected, whose lengths sum
// within the bytes allowed. A fetch that expects no history refuses a set that carries one.
export function requireHistoryWithin(
  name: string,
  expected: Readonly<{ layers: number; maxBytes: number }> | null,
  described: readonly DescribedArtifact[],
): void {
  const histories = described.filter((item) => item.config.kind === 'checkpoint-history');
  const layers = expected?.layers ?? 0;

  if (histories.length !== (layers > 0 ? 1 : 0)) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `set ${name} carries ${String(histories.length)} checkpoint histories, and the fetch expects ${layers > 0 ? 'one' : 'none'}`,
    );
  }

  const [history] = histories;

  if (history === undefined || expected === null) {
    return;
  }

  if (history.config.parentDigest !== null) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `set ${name} carries a history that names a parent, and a history has none`,
    );
  }

  if (history.layers.length !== layers) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `set ${name} carries ${String(history.layers.length)} checkpoints, and the fetch expects ${String(layers)}`,
    );
  }

  const declared = history.layers.reduce((sum, layer) => sum + layer.size, 0);

  if (declared > expected.maxBytes) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `set ${name} declares ${String(declared)} bytes of checkpoints, over the ${String(expected.maxBytes)} that the fetch allows`,
    );
  }
}
