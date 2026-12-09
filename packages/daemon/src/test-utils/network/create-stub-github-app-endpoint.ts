import { HttpResponse, http } from 'msw';

interface StubInstallationTokenRequest {
  readonly installationId: string;
  readonly authorization: string | null;
  readonly accept: string | null;
  readonly apiVersion: string | null;

  // the JSON body the broker sent; null when it sent none
  readonly body: unknown;
}

interface StubInstallationTokenReply {
  // what GitHub says the token can do; left out, it echoes the request
  readonly permissions?: Readonly<Record<string, string>>;
  readonly repositories?: readonly string[];
}

type StubInstallationTokenAnswer =
  | {
      readonly kind: 'token';
      readonly token: string;
      readonly expiresAt: () => number;
      readonly reply: StubInstallationTokenReply;
    }
  | { readonly kind: 'refused'; readonly status: number; readonly message: string }
  | { readonly kind: 'silent' };

// GitHub's installation token endpoint: the next answer queued, one per request, and a 401 when
// none is queued.
export function createStubGithubAppEndpoint() {
  const answers: StubInstallationTokenAnswer[] = [];
  const requests: StubInstallationTokenRequest[] = [];

  const handler = http.post(
    'https://api.github.com/app/installations/:installationId/access_tokens',
    async (info) => {
      const headers = info.request.headers;

      const text = await info.request.text();

      const body: unknown = text === '' ? null : JSON.parse(text);

      requests.push({
        installationId: String(info.params['installationId']),
        authorization: headers.get('authorization'),
        accept: headers.get('accept'),
        apiVersion: headers.get('x-github-api-version'),
        body,
      });

      const answer = answers.shift();

      if (answer?.kind === 'silent') {
        return HttpResponse.error();
      }

      if (answer === undefined || answer.kind === 'refused') {
        return HttpResponse.json(
          { message: answer?.message ?? 'Bad credentials' },
          { status: answer?.status ?? 401 },
        );
      }

      const asked = readAsked(body);

      return HttpResponse.json(
        {
          token: answer.token,
          expires_at: new Date(answer.expiresAt()).toISOString(),
          permissions: answer.reply.permissions ?? { ...asked.permissions, metadata: 'read' },
          ...((answer.reply.repositories ?? asked.repositories) !== undefined && {
            repositories: (answer.reply.repositories ?? asked.repositories ?? []).map((name) => ({
              name,
            })),
          }),
        },
        { status: 201 },
      );
    },
  );

  return {
    handler,
    requests,
    issue: (
      token: string,
      expiresAt: () => number,
      reply: Readonly<StubInstallationTokenReply> = {},
    ): void => {
      answers.push({ kind: 'token', token, expiresAt, reply });
    },
    refuse: (status: number, message = 'Bad credentials'): void => {
      answers.push({ kind: 'refused', status, message });
    },
    staySilent: (): void => {
      answers.push({ kind: 'silent' });
    },
  };
}

function readAsked(body: unknown): {
  readonly permissions: Record<string, string>;
  readonly repositories: readonly string[] | undefined;
} {
  if (typeof body !== 'object' || body === null) {
    return { permissions: {}, repositories: undefined };
  }

  const permissions =
    'permissions' in body && typeof body.permissions === 'object' && body.permissions !== null
      ? Object.fromEntries(
          Object.entries(body.permissions).map(([name, level]) => [name, String(level)]),
        )
      : {};

  const repositories =
    'repositories' in body && Array.isArray(body.repositories)
      ? body.repositories.map(String)
      : undefined;

  return { permissions, repositories };
}
