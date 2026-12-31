import * as z from 'zod';
import type { OAuthCredential } from './oauth-credential';

const TAILSCALE_API = 'https://api.tailscale.com/api/v2';
const TOKEN_MARGIN_MS = 60_000;
const REQUEST_LIMIT_MS = 30_000;

const ServiceSchema = z
  .object({
    name: z.string(),
    comment: z.string().optional(),
    ports: z.array(z.string()).readonly().optional(),
    tags: z.array(z.string()).readonly().nullable().optional(),
  })
  .readonly();

export type TailnetService = z.infer<typeof ServiceSchema>;

const ServiceListSchema = z.object({ vipServices: z.array(ServiceSchema).nullable().optional() });
const TokenSchema = z.object({ access_token: z.string(), expires_in: z.number().positive() });

export interface ServiceDefinition {
  readonly name: string;
  readonly comment: string;
  readonly ports: readonly string[];
  readonly tags: readonly string[];
}

// the OAuth client's `services` scope reaches every service on the tailnet,
// so the caller decides which ones are this host's
export interface ServicesApi {
  readonly listServices: () => Promise<readonly TailnetService[]>;

  readonly readService: (name: string) => Promise<TailnetService | null>;
  readonly writeService: (definition: ServiceDefinition) => Promise<void>;

  readonly removeService: (name: string) => Promise<void>;
}

class TailscaleApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);

    this.name = 'TailscaleApiError';
    this.status = status;
  }
}

interface ServicesApiOptions {
  readonly readCredential: () => OAuthCredential;
  readonly apiUrl?: string;
  readonly now: () => number;
  readonly fetch: typeof fetch;

  // cuts a request under way, so a slow answer never holds up a stop
  readonly stopping?: AbortSignal;
}

export function createServicesApi(options: ServicesApiOptions): ServicesApi {
  const base = options.apiUrl ?? TAILSCALE_API;
  const now = options.now;
  const token: { value: string | null; expiresAt: number } = { value: null, expiresAt: 0 };

  const buildSignal = (): AbortSignal => {
    const timeout = AbortSignal.timeout(REQUEST_LIMIT_MS);

    return options.stopping === undefined ? timeout : AbortSignal.any([timeout, options.stopping]);
  };

  const resolveToken = async (): Promise<string> => {
    if (token.value !== null && now() < token.expiresAt - TOKEN_MARGIN_MS) {
      return token.value;
    }

    const credential = options.readCredential();

    const response = await options.fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: credential.clientId,
        client_secret: credential.clientSecret,
        grant_type: 'client_credentials',
        scope: 'services',
      }),
      signal: buildSignal(),
    });

    const text = await response.text();

    if (!response.ok) {
      // an outage or a rate limit passes, but Tailscale keeps refusing a client that it no longer knows
      const fix = [400, 401, 403].includes(response.status)
        ? ': replace the OAuth client in the credential file'
        : '';

      throw new TailscaleApiError(
        `Tailscale OAuth token: ${String(response.status)} ${readErrorText(text)}${fix}`,
        response.status,
      );
    }

    const parsed = TokenSchema.parse(JSON.parse(text));

    token.value = parsed.access_token;
    token.expiresAt = now() + parsed.expires_in * 1000;

    return parsed.access_token;
  };

  const sendRequest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const bearer = await resolveToken();

    const response = await options.fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: buildSignal(),
    });

    const text = await response.text();

    if (response.status === 401) {
      token.value = null;
    }

    if (!response.ok) {
      throw new TailscaleApiError(
        `Tailscale ${method} ${path}: ${String(response.status)} ${readErrorText(text)}`,
        response.status,
      );
    }

    return text === '' ? null : JSON.parse(text);
  };

  return {
    listServices: async () => {
      const result = await sendRequest('GET', '/tailnet/-/services');

      return ServiceListSchema.parse(result).vipServices ?? [];
    },
    readService: async (name) => {
      try {
        const result = await sendRequest('GET', toPath(name));

        return ServiceSchema.parse(result);
      } catch (error) {
        if (error instanceof TailscaleApiError && error.status === 404) {
          return null;
        }

        throw error;
      }
    },
    writeService: async (definition) => {
      await sendRequest('PUT', toPath(definition.name), definition);
    },
    removeService: async (name) => {
      try {
        await sendRequest('DELETE', toPath(name));
      } catch (error) {
        if (!(error instanceof TailscaleApiError && error.status === 404)) {
          throw error;
        }
      }
    },
  };
}

const ErrorSchema = z.object({ message: z.string() });

function readErrorText(text: string): string {
  try {
    return ErrorSchema.parse(JSON.parse(text)).message;
  } catch {
    return text.slice(0, 200);
  }
}

function toPath(name: string): string {
  return `/tailnet/-/services/${encodeURIComponent(name)}`;
}
