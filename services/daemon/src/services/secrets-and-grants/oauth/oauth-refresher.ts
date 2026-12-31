import type { OAuthConfig } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildBackoffMs } from '../../../platform/process/build-backoff-ms';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { createSingleFlight } from '../../../platform/process/single-flight';
import { startTicker } from '../../../platform/process/ticker';
import type { Ticker, TickerTimer } from '../../../platform/process/ticker';
import { readAnswer } from '../read-answer';
import type { AnswerTarget, OAuthFetch } from '../read-answer';
import { runInSecretQueue } from '../secrets/require-outside-secret-queue';
import type { SecretFiles } from '../secrets/secret-files';
import { listSecrets } from '../storage/list-secrets';
import { readSecret } from '../storage/read-secret';
import type { SecretRecord, SecretTableSource } from '../storage/types';
import { isDue } from './is-due';
import { formatOAuthState, parseOAuthState, readJwtExpiry } from './parse-oauth-state';
import type { OAuthStateFile } from './parse-oauth-state';
import { parseTokenAnswer } from './parse-token-answer';
import type { Classified, TokenResponse } from './parse-token-answer';

type RefreshOutcome =
  | { readonly kind: 'refreshed'; readonly rotated: boolean }
  | { readonly kind: 'transient'; readonly error: string }
  | { readonly kind: 'needs-login'; readonly error: string }
  | { readonly kind: 'dropped' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'skipped' };

export interface OAuthRefresher {
  // `check` runs once the secret's lock is held, before the refresh writes; a refresh that names
  // one takes the lock itself instead of joining a refresh in flight, so its failure is its own
  readonly refresh: (
    name: string,
    force: boolean,
    check?: () => Promise<unknown>,
  ) => Promise<RefreshOutcome>;

  readonly refreshAfterRejection: (name: string, refreshedAt: number | null) => Promise<boolean>;

  readonly withLock: <T>(name: string, work: () => Promise<T>) => Promise<T>;

  readonly tick: () => Promise<void>;

  readonly start: () => void;
  readonly stop: () => Promise<void>;
}

interface OAuthRefresherDeps {
  readonly db: SecretTableSource;
  readonly files: Pick<SecretFiles, 'read' | 'rewrite'>;
  readonly resolveUpstream: AnswerTarget['resolveUpstream'];
  readonly fetch: OAuthFetch;
  readonly now: () => number;
  readonly timeoutMs?: number;
  readonly timer?: TickerTimer | undefined;
}

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;
const REJECTION_FLOOR_MS = 5 * 60_000;

export function createOAuthRefresher(deps: OAuthRefresherDeps): OAuthRefresher {
  const now = deps.now;

  const target: AnswerTarget = {
    send: deps.fetch,
    resolveUpstream: deps.resolveUpstream,
    timeoutMs: deps.timeoutMs ?? 30_000,
  };

  const locks = buildKeyedMutex();
  const inflight = createSingleFlight<RefreshOutcome>();

  const backoff = new Map<string, { failures: number; nextAt: number }>();

  // a result whose write failed is kept: a rotated refresh token in it may be
  // the only live one
  const unsaved = new Map<string, { valueFile: string; state: OAuthStateFile }>();

  // work for a secret whose lock another task holds runs apart from the pass, so the pass ends
  const detached = new Map<string, Promise<void>>();

  // A refresh that checks its caller joins no other, so the stop finds it here.
  const checkedRefreshes = new Set<Promise<RefreshOutcome>>();

  const lifecycle = { stopping: false };
  const timer: { ticker: Ticker | null } = { ticker: null };

  const withLock: OAuthRefresher['withLock'] = (name, work) =>
    locks.runExclusive(name, () => runInSecretQueue(work));

  const writeState = (
    name: string,
    valueFile: string,
    state: Readonly<OAuthStateFile>,
  ): boolean => {
    try {
      deps.files.rewrite(valueFile, formatOAuthState(state));
      unsaved.delete(name);

      return true;
    } catch (error) {
      unsaved.set(name, { valueFile, state });

      getImpdLogger('broker').warning(
        'oauth secret {name}: could not write its value file: {error}',
        { name, error: getErrorMessage(error) },
      );

      return false;
    }
  };

  const loadState = (name: string, secret: Readonly<SecretRecord>): OAuthStateFile | null => {
    const kept = unsaved.get(name);

    if (kept?.valueFile === secret.valueFile) {
      return kept.state;
    }

    const text = deps.files.read(secret.valueFile);

    return text === null ? null : parseOAuthState(text);
  };

  const sendTokenRequest = async (
    config: Readonly<OAuthConfig>,
    refreshToken: string,
  ): Promise<Classified> => {
    const fields = {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.clientId,
    };

    const headers = new Headers({ accept: 'application/json' });

    let body: string;

    if (config.tokenFormat === 'json') {
      headers.set('content-type', 'application/json');

      body = JSON.stringify(fields);
    } else {
      headers.set('content-type', 'application/x-www-form-urlencoded');

      body = new URLSearchParams(fields).toString();
    }

    const answer = await readAnswer(target, {
      method: 'POST',
      url: new URL(config.tokenUrl),
      headers,
      body,
    });

    if ('error' in answer) {
      return { kind: 'transient', error: answer.error };
    }

    return parseTokenAnswer(answer.status, answer.text);
  };

  // `check` runs after the reads and before the first write or the provider call, so a credential
  // that went during the reads leaves the secret as it was
  const runRefresh = async (
    name: string,
    force: boolean,
    check?: () => Promise<unknown>,
  ): Promise<RefreshOutcome> => {
    const secret = await readSecret(deps.db, name);

    if (!isOAuthSecret(secret)) {
      unsaved.delete(name);
      backoff.delete(name);

      return { kind: 'gone' };
    }

    const state = loadState(name, secret);

    if (state === null) {
      getImpdLogger('broker').info('oauth secret {name}: its value file is missing or unreadable', {
        name,
      });

      return { kind: 'unreadable' };
    }

    await check?.();

    if (unsaved.has(name) && !writeState(name, secret.valueFile, state)) {
      return { kind: 'transient', error: 'value file not writable' };
    }

    if (!force && state.status === 'needs_login') {
      return { kind: 'needs-login', error: state.error ?? 'needs login' };
    }

    // impd gives this stop 40 s and one request can take 30, so a second one could be cut off after
    // the provider has rotated the token
    if (lifecycle.stopping) {
      return { kind: 'transient', error: 'impd is stopping' };
    }

    const classified = await sendTokenRequest(secret.oauth, state.refreshToken);
    const current = await readSecret(deps.db, name);

    if (current?.valueFile !== secret.valueFile || current.generation !== secret.generation) {
      getImpdLogger('broker').info(
        'oauth secret {name} was replaced or deleted during a refresh; its result was dropped',
        { name },
      );

      return { kind: 'dropped' };
    }

    if (classified.kind === 'ok') {
      return applyTokens(name, secret, state, classified.tokens);
    }

    return applyFailure(name, secret, state, classified);
  };

  const applyTokens = (
    name: string,
    secret: Readonly<SecretRecord>,
    state: Readonly<OAuthStateFile>,
    tokens: Readonly<TokenResponse>,
  ): RefreshOutcome => {
    const at = now();
    const accessToken = tokens.accessToken ?? state.accessToken;

    if (accessToken === null) {
      // a rotated refresh token is the only live one: keep it
      const kept =
        tokens.refreshToken === null ? state : { ...state, refreshToken: tokens.refreshToken };

      return writeTransient(name, secret, kept, 'no access token in the response');
    }

    const refreshToken = tokens.refreshToken ?? state.refreshToken;

    // a response with only a rotated refresh token leaves the access token
    // and its expiry as they were: expires_in describes a new access token
    let expiresAt: number | null;

    if (tokens.accessToken === null) {
      expiresAt = state.expiresAt;
    } else if (tokens.expiresInMs === null) {
      expiresAt = readJwtExpiry(accessToken);
    } else {
      expiresAt = at + tokens.expiresInMs;
    }

    if (expiresAt !== null && !isValidTime(expiresAt)) {
      expiresAt = null;
    }

    const next: OAuthStateFile = {
      // oxlint-disable-next-line id-length -- `v` is the OAuth state file's version field
      v: 1,
      refreshToken,
      accessToken,
      idToken: tokens.idToken ?? state.idToken,
      expiresAt,
      refreshedAt: at,
      status: 'ready',
      error: null,
    };

    writeState(name, secret.valueFile, next);

    backoff.delete(name);

    const rotated = refreshToken !== state.refreshToken;

    getImpdLogger('broker').info(
      'oauth secret {name} refreshed; refresh token rotated: {rotated}; expires {expiry}',
      {
        name,
        rotated: rotated ? 'yes' : 'no',
        expiry: expiresAt === null ? 'never known' : new Date(expiresAt).toISOString(),
      },
    );

    return { kind: 'refreshed', rotated };
  };

  const writeTransient = (
    name: string,
    secret: Readonly<SecretRecord>,
    state: Readonly<OAuthStateFile>,
    error: string,
  ): RefreshOutcome => {
    const failures = (backoff.get(name)?.failures ?? 0) + 1;
    const delay = buildBackoffMs(failures, { baseMs: BACKOFF_BASE_MS, capMs: BACKOFF_CAP_MS });

    backoff.set(name, { failures, nextAt: now() + delay });

    writeState(name, secret.valueFile, { ...state, error });

    getImpdLogger('broker').warning(
      'oauth secret {name} could not refresh: {error}; trying again in {delayMin} min',
      { name, error, delayMin: String(Math.round(delay / 60_000)) },
    );

    return { kind: 'transient', error };
  };

  const applyFailure = (
    name: string,
    secret: Readonly<SecretRecord>,
    state: Readonly<OAuthStateFile>,
    failure: Exclude<Classified, { kind: 'ok' }>,
  ): RefreshOutcome => {
    if (failure.kind === 'transient') {
      return writeTransient(name, secret, state, failure.error);
    }

    backoff.delete(name);

    writeState(name, secret.valueFile, { ...state, status: 'needs_login', error: failure.error });

    if (state.status !== 'needs_login') {
      getImpdLogger('broker').warning('oauth secret {name} needs a new sign-in: {error}', {
        name,
        error: failure.error,
      });
    }

    return { kind: 'needs-login', error: failure.error };
  };

  const startRefresh = async (
    name: string,
    force: boolean,
    check?: () => Promise<unknown>,
  ): Promise<RefreshOutcome> => {
    if (lifecycle.stopping) {
      return { kind: 'transient', error: 'impd is stopping' };
    }

    const runChecked = async (): Promise<RefreshOutcome> => {
      const running = withLock(name, async () => {
        await check?.();

        return runRefresh(name, force, check);
      });

      checkedRefreshes.add(running);

      try {
        return await running;
      } finally {
        checkedRefreshes.delete(running);
      }
    };

    const run = (): Promise<RefreshOutcome> =>
      check === undefined
        ? inflight.run(name, () => withLock(name, () => runRefresh(name, force)))
        : runChecked();

    const outcome = await run();

    if (outcome.kind === 'skipped' || (force && outcome.kind === 'superseded')) {
      return run();
    }

    return outcome;
  };

  const runRejectedRefresh = async (
    name: string,
    refreshedAt: number | null,
  ): Promise<RefreshOutcome> => {
    const secret = await readSecret(deps.db, name);

    if (!isOAuthSecret(secret)) {
      return { kind: 'gone' };
    }

    const state = loadState(name, secret);

    if (state === null) {
      return { kind: 'unreadable' };
    }

    if (state.refreshedAt !== refreshedAt) {
      return state.status === 'ready' ? { kind: 'superseded' } : { kind: 'skipped' };
    }

    const at = now();
    const wait = backoff.get(name);

    if (
      state.status !== 'ready' ||
      (wait !== undefined && wait.nextAt > at) ||
      (state.refreshedAt !== null && at - state.refreshedAt < REJECTION_FLOOR_MS)
    ) {
      return { kind: 'skipped' };
    }

    getImpdLogger('broker').warning(
      'oauth secret {name}: a granted host refused its access token; refreshing',
      { name },
    );

    return runRefresh(name, false);
  };

  const refreshAfterRejection = async (
    name: string,
    refreshedAt: number | null,
  ): Promise<boolean> => {
    if (lifecycle.stopping) {
      return false;
    }

    try {
      const outcome = await inflight.run(name, () =>
        withLock(name, () => runRejectedRefresh(name, refreshedAt)),
      );

      return outcome.kind === 'refreshed' || outcome.kind === 'superseded';
    } catch (error) {
      getImpdLogger('broker').warning('oauth secret {name}: {error}', {
        name,
        error: getErrorMessage(error),
      });

      return false;
    }
  };

  const writeUnsaved = async (name: string): Promise<void> => {
    if (!unsaved.has(name)) {
      return;
    }

    try {
      await withLock(name, async () => {
        const kept = unsaved.get(name);

        if (kept === undefined) {
          return;
        }

        const current = await readSecret(deps.db, name);

        if (!isOAuthSecret(current) || current.valueFile !== kept.valueFile) {
          unsaved.delete(name);

          return;
        }

        writeState(name, kept.valueFile, kept.state);
      });
    } catch (error) {
      getImpdLogger('broker').warning('oauth secret {name}: {error}', {
        name,
        error: getErrorMessage(error),
      });
    }
  };

  const refreshQuietly = async (name: string): Promise<void> => {
    try {
      await startRefresh(name, false);
    } catch (error) {
      getImpdLogger('broker').warning('oauth secret {name}: {error}', {
        name,
        error: getErrorMessage(error),
      });
    }
  };

  // A secret whose lock is held finishes in the background, so it does not stall the pass.
  const runDueRefreshes = async (): Promise<void> => {
    try {
      for (const secret of await listSecrets(deps.db)) {
        if (lifecycle.stopping) {
          break;
        }

        if (!isOAuthSecret(secret)) {
          continue;
        }

        if (detached.has(secret.name)) {
          continue;
        }

        const held = locks.isLocked(secret.name);
        const work: Promise<void>[] = [writeUnsaved(secret.name)];
        const at = now();
        const wait = backoff.get(secret.name);

        const state =
          wait !== undefined && wait.nextAt > at ? null : loadState(secret.name, secret);

        if (state !== null && isDue(state, at)) {
          work.push(refreshQuietly(secret.name));
        }

        if (held) {
          detachWork(secret.name, work);
        } else {
          await Promise.all(work);
        }
      }
    } catch (error) {
      getImpdLogger('broker').warning('oauth refresh check failed: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  const detachWork = (name: string, work: readonly Promise<void>[]): void => {
    const settle = async (): Promise<void> => {
      await Promise.all(work);

      detached.delete(name);
    };

    detached.set(name, settle());
  };

  return {
    refresh: startRefresh,
    refreshAfterRejection,
    withLock,
    tick: runDueRefreshes,
    start: () => {
      timer.ticker = startTicker({
        label: 'oauth-refresh',
        intervalMs: 60_000,
        firstDelayMs: 0,
        task: runDueRefreshes,
        timer: deps.timer,
      });
    },
    stop: async () => {
      lifecycle.stopping = true;

      await timer.ticker?.stop();
      await inflight.waitForAll();
      await Promise.allSettled(checkedRefreshes);
      await Promise.all(detached.values());
      await Promise.allSettled([...unsaved.keys()].map((name) => writeUnsaved(name)));
    },
  };
}

function isOAuthSecret(
  secret: Readonly<SecretRecord> | undefined,
): secret is SecretRecord & { readonly oauth: OAuthConfig } {
  return secret?.kind === 'oauth' && secret.oauth !== null;
}

function isValidTime(durationMs: number): boolean {
  return Number.isFinite(durationMs) && !Number.isNaN(new Date(durationMs).getTime());
}
