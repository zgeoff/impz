import { buildBackupPorts } from '../../impd/build-backup-ports';
import { buildStubHostParts } from './build-stub-host-parts';

// What the manifest of a backup is parsed with, for a host whose parts are stand-ins.
export function buildStubManifestDeps() {
  const ports = buildBackupPorts({ dataDir: '/data', guestArch: 'arm64' });

  return { ...ports, hostParts: buildStubHostParts() };
}
