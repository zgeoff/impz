import { HttpResponse, http } from 'msw';

interface StubInstallationTokenRequest {
  readonly installationId: string;
  readonly authorization: string | null;
  readonly accept: string | null;
  readonly apiVersion: string | null;
}

type StubInstallationTokenAnswer =
  | { readonly kind: 'token'; readonly token: string; readonly expiresAt: () => number }
  | { readonly kind: 'refused'; readonly status: number };

export function createStubGithubAppEndpoint() {
  const answers: StubInstallationTokenAnswer[] = [];
  const requests: StubInstallationTokenRequest[] = [];

  const handler = http.post(
    'https://api.github.com/app/installations/:installationId/access_tokens',
    (info) => {
      const headers = info.request.headers;

      requests.push({
        installationId: String(info.params['installationId']),
        authorization: headers.get('authorization'),
        accept: headers.get('accept'),
        apiVersion: headers.get('x-github-api-version'),
      });

      const answer = answers.shift();

      if (answer === undefined || answer.kind === 'refused') {
        return HttpResponse.json({ message: 'Bad credentials' }, { status: answer?.status ?? 401 });
      }

      return HttpResponse.json(
        { token: answer.token, expires_at: new Date(answer.expiresAt()).toISOString() },
        { status: 201 },
      );
    },
  );

  return {
    handler,
    requests,
    issue: (token: string, expiresAt: () => number): void => {
      answers.push({ kind: 'token', token, expiresAt });
    },
    refuse: (status: number): void => {
      answers.push({ kind: 'refused', status });
    },
  };
}
