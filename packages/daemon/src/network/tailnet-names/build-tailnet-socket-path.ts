import { createHash } from 'node:crypto';
import { join } from 'node:path';

const LABEL_HEX_LENGTH = 32;

export function buildTailnetSocketsDir(dataDir: string): string {
  return join(dataDir, 'tailnet-names', 'sockets');
}

// The path names the imp and the service together, so a service that outlives its imp, or an imp
// that changes its service name, leaves a path that no listener serves.
export function buildTailnetSocketPath(dataDir: string, impId: string, service: string): string {
  const digest = createHash('sha256').update(`${impId}\n${service}`).digest('hex');

  return join(buildTailnetSocketsDir(dataDir), `${digest.slice(0, LABEL_HEX_LENGTH)}.sock`);
}
