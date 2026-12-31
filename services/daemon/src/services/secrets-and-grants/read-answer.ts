interface OAuthRequest {
  readonly method: 'GET' | 'POST';
  readonly headers: Headers;
  readonly body?: string;
  readonly redirect: 'manual';
  readonly signal: AbortSignal;
  readonly tls?: { readonly ca: readonly string[] };
}

export type OAuthFetch = (url: string, init: OAuthRequest) => Promise<Response>;

export interface AnswerTarget {
  readonly send: OAuthFetch;
  readonly resolveUpstream: (host: string) => {
    readonly origin: string;
    readonly ca: readonly string[] | null;
  };
  readonly timeoutMs: number;
}

export type Answer =
  | { readonly status: number; readonly text: string }
  | { readonly error: string };

interface AnswerRequest {
  readonly method: 'GET' | 'POST';
  readonly url: URL;
  readonly headers: Headers;
  readonly body?: string | undefined;
}

export async function readAnswer(
  target: Readonly<AnswerTarget>,
  request: Readonly<AnswerRequest>,
): Promise<Answer> {
  const url = request.url;
  const upstream = target.resolveUpstream(url.host);

  try {
    const response = await target.send(`${upstream.origin}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined && { body: request.body }),
      redirect: 'manual',
      signal: AbortSignal.timeout(target.timeoutMs),
      ...(upstream.ca !== null && { tls: { ca: upstream.ca } }),
    });

    return { status: response.status, text: await response.text() };
  } catch (error) {
    return {
      error: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network error',
    };
  }
}
