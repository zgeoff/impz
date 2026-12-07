import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UsageError } from '../cli/usage-error';
import { checkHostName, readHostConfig, resolveConfigDir } from './read-host-config';
import type { CliEnv } from './read-host-config';
import { updateLegacyConfig } from './update-legacy-config';

export interface CliConfig {
  readonly url: string;
  readonly token: string | null;

  // the saved host whose own token the config carries; null when the url or the token came from
  // elsewhere, such as IMP_URL or IMP_TOKEN, so that `--host <name>` would not reach the same host
  readonly host: string | null;

  // the saved host whose url the config carries, even when IMP_TOKEN replaced its token; null when
  // the url came from IMP_URL or the default
  readonly savedName: string | null;
}

const DEFAULT_URL = 'http://localhost:7070';

export function loadCliConfig(
  env: CliEnv,
  host: string | null,
  warn: (line: string) => void = console.error,
): CliConfig {
  const envToken = readVariable(env, 'IMP_TOKEN');
  const named = host === null ? readHostVariable(env) : checkHostName(host);

  if (named !== null) {
    if (envToken !== null) {
      warn(`impz: note: IMP_TOKEN is ignored; ${named} uses its saved token`);
    }

    return loadSavedHost(env, named, warn);
  }

  const envUrl = readVariable(env, 'IMP_URL');

  if (envUrl !== null) {
    if (!isHttpUrl(envUrl)) {
      throw new UsageError(`IMP_URL is not an http(s) URL: ${envUrl}`);
    }

    return { url: envUrl, token: envToken, host: null, savedName: null };
  }

  const config = readHostConfig(env, warn);

  if (config.current !== null) {
    const saved = loadSavedHost(env, config.current, warn);

    return envToken === null ? saved : { ...saved, token: envToken, host: null };
  }

  return {
    url: DEFAULT_URL,
    token: envToken ?? readTokenFile(env, warn),
    host: null,
    savedName: null,
  };
}

export function isHttpUrl(url: string): boolean {
  return /^https?:$/u.test(URL.parse(url)?.protocol ?? '');
}

function loadSavedHost(env: CliEnv, name: string, warn: (line: string) => void): CliConfig {
  const saved = readHostConfig(env, warn).hosts[name];

  if (saved === undefined) {
    throw new UsageError(
      `no saved host ${name} (see impz host ls, or impz login <url> --name ${name})`,
    );
  }

  return { url: saved.url, token: saved.token, host: name, savedName: name };
}

function readHostVariable(env: CliEnv): string | null {
  const name = readVariable(env, 'IMP_HOST');

  if (name?.includes('://') === true) {
    throw new UsageError('IMP_HOST names a saved host; use IMP_URL');
  }

  return name === null ? null : checkHostName(name);
}

function readTokenFile(env: CliEnv, warn: (line: string) => void): string | null {
  const directory = resolveConfigDir(env);

  updateLegacyConfig(directory, warn);

  const path = join(directory, 'token');

  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

function readVariable(env: CliEnv, name: string): string | null {
  const value = env[name];

  return value === undefined || value === '' ? null : value;
}
