import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import { buildStubHostParts } from './build-stub-host-parts';

// What the manifest of a backup is parsed with, for a host whose parts are stand-ins.
export function buildStubManifestDeps() {
  return { hostParts: buildStubHostParts(), buildDigestTag };
}
