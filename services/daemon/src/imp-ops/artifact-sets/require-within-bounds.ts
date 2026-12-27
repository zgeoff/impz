import { MAX_DOCUMENT_BYTES } from '../../features/moves/sets/constants';
import { ArtifactSetError } from './artifact-set-error';

// A bounded fetch takes this many artifacts at most
export const MAX_BOUNDED_MANIFESTS = 64;

// Refuses a set whose layers declare more than the fetch's limit, before any blob is staged. Each
// manifest may add a document, so the limit grows by one document's allowance for each.
export function requireWithinBounds(
  name: string,
  maxBytes: number | null,
  described: readonly Readonly<{ layers: readonly { readonly size: number }[] }>[],
): void {
  if (maxBytes === null) {
    return;
  }

  const declared = described.reduce(
    (sum, item) => sum + item.layers.reduce((layerSum, layer) => layerSum + layer.size, 0),
    0,
  );

  const allowed = maxBytes + described.length * MAX_DOCUMENT_BYTES;

  if (declared > allowed) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `set ${name} declares ${String(declared)} bytes of layers, over the ${String(allowed)} that its ticket allows`,
    );
  }
}
