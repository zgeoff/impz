import * as z from 'zod';
import { isHeaderSafeToken } from './parse-oauth-state';
import type { Classified } from './parse-token-answer';

const AnswerSchema = z.object({ token: z.string(), expires_at: z.string() });

// Every failure is transient: a key GitHub refuses, a revoked installation and an outage all wait
// on the same backoff, and none of them needs a person to sign in again.
export function parseInstallationTokenAnswer(status: number, text: string, at: number): Classified {
  if (status < 200 || status >= 300) {
    return { kind: 'transient', error: `HTTP ${String(status)}` };
  }

  let body: unknown = null;

  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }

  const parsed = AnswerSchema.safeParse(body);
  const expiresAt = parsed.success ? Date.parse(parsed.data.expires_at) : Number.NaN;

  if (
    !parsed.success ||
    !isHeaderSafeToken(parsed.data.token) ||
    Number.isNaN(expiresAt) ||
    expiresAt <= at
  ) {
    return { kind: 'transient', error: 'invalid response' };
  }

  return {
    kind: 'ok',
    tokens: {
      accessToken: parsed.data.token,
      refreshToken: null,
      idToken: null,
      expiresInMs: null,
      expiresAt,
    },
  };
}
