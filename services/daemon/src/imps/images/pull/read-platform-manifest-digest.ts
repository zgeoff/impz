import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { GuestExec } from '../builders/guest-exec';
import { pickPlatformManifestDigest } from './pick-platform-manifest-digest';

interface PlatformManifestOptions {
  // the registry digest of the pull, `repository@sha256:…`
  readonly pulled: string;
  readonly platform: string;
  readonly signal: AbortSignal;
}

// Null when the builder's engine cannot read the manifest, such as a registry it reaches over
// plain HTTP, so the image keeps the hash of its export for a digest.
export async function readPlatformManifestDigest(
  exec: GuestExec,
  options: Readonly<PlatformManifestOptions>,
): Promise<string | null> {
  const pulledDigest = options.pulled.slice(options.pulled.indexOf('@') + 1);

  const inspected = await exec(['docker', 'manifest', 'inspect', options.pulled], {
    signal: options.signal,
  });

  options.signal.throwIfAborted();

  if (inspected.exitCode !== 0) {
    getImpdLogger('image').warning('cannot read the manifest of {pulled}: {error}', {
      pulled: options.pulled,
      error: inspected.stderr.trim(),
    });

    return null;
  }

  try {
    return pickPlatformManifestDigest(inspected.stdout, pulledDigest, options.platform);
  } catch {
    return null;
  }
}
