import { onTestFinished } from 'bun:test';

interface StubGithubReleasesOptions {
  // null stands for a repo with no release, whose /releases/latest GitHub
  // redirects to the releases page
  readonly latest: string | null;
  readonly assets: Readonly<Record<string, string>>;

  // a mirror redirects /latest to <mirror>/tag/<tag>, with no /releases in it
  readonly mirrorRedirect?: boolean;

  // some mirrors answer a HEAD of their tag page with 204 and no body
  readonly emptyTagPage?: boolean;

  readonly pathsToRateLimitOnce?: readonly string[];
  readonly retryAfterSeconds?: number;
}

export interface StubGithubReleases {
  readonly url: string;
  readonly requests: readonly string[];
}

export function startStubGithubReleases(options: StubGithubReleasesOptions): StubGithubReleases {
  const requests: string[] = [];

  const handleRequest = (request: Request) => {
    const full = new URL(request.url).pathname;

    // served under /releases, as GitHub does, so a redirect to /releases/tag/<tag> matches
    const path = full.startsWith('/releases') ? full.slice('/releases'.length) || '/' : full;
    const firstRequest = !requests.includes(path);

    requests.push(path);

    if (firstRequest && options.pathsToRateLimitOnce?.includes(path) === true) {
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'retry-after': String(options.retryAfterSeconds ?? 0) },
      });
    }

    if (path === '/latest') {
      const location =
        options.latest === null
          ? '/releases'
          : `${options.mirrorRedirect === true ? '' : '/releases'}/tag/${options.latest}`;

      return Response.redirect(location, 302);
    }

    if (path.startsWith('/tag/') && options.emptyTagPage === true) {
      return new Response(null, { status: 204 });
    }

    if (path.startsWith('/tag/') || path === '/') {
      return new Response('release page');
    }

    const asset = path.startsWith('/download/')
      ? options.assets[path.slice('/download/'.length)]
      : undefined;

    return asset === undefined ? new Response('Not Found', { status: 404 }) : new Response(asset);
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: handleRequest,
  });

  onTestFinished(() => server.stop(true));

  return { url: `http://127.0.0.1:${String(server.port)}/releases`, requests };
}
