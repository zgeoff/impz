import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function token(dataDir: string, mintSecret: () => string): string {
  const path = join(dataDir, 'token');

  if (existsSync(path)) {
    return readFileSync(path, 'utf8').trim();
  }

  const secret = mintSecret();

  writeFileSync(path, `${secret}\n`, { mode: 0o600, flag: 'wx' });

  return secret;
}
