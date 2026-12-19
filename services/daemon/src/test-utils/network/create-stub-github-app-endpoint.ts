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

  // a repo as a bare name in the installation's account, which gets the ID the stub keeps for it,
  // or as a full name with its own ID
  readonly repositories?: readonly (string | { readonly fullName: string; readonly id: number })[];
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

type StubAccountType = 'User' | 'Organization';

interface StubInstallation {
  readonly id: string;
  readonly login: string;
  readonly type: StubAccountType;
}

// GitHub's App, installation lookups and token endpoint. The App is installed on no account until a
// test installs it. A token request takes the next answer queued, and gets 401 when none is queued
// and 404 for an installation the stub doesn't know.
export function createStubGithubAppEndpoint() {
  const answers: StubInstallationTokenAnswer[] = [];
  const appAnswers: { readonly status: number; readonly message: string }[] = [];
  const requests: StubInstallationTokenRequest[] = [];
  const appRequests: { readonly authorization: string | null }[] = [];
  const lookups: string[] = [];
  const installations: StubInstallation[] = [];

  // the ID that GitHub gives each repo by its lowercase full name: the same on every answer, until
  // a test gives a name another repo
  const repoIds = new Map<string, number>();

  const readRepoId = (fullName: string): number => {
    const key = fullName.toLowerCase();
    const known = repoIds.get(key);

    if (known !== undefined) {
      return known;
    }

    const made = 1000 + repoIds.size;

    repoIds.set(key, made);

    return made;
  };

  const answerLookup = (type: StubAccountType, owner: string) => {
    const found = installations.find(
      (installation) =>
        installation.type === type && installation.login.toLowerCase() === owner.toLowerCase(),
    );

    return found === undefined
      ? HttpResponse.json({ message: 'Not Found' }, { status: 404 })
      : HttpResponse.json({
          id: Number(found.id),
          account: { login: found.login, type: found.type },
        });
  };

  const userLookup = http.get('https://api.github.com/users/:owner/installation', (info) => {
    const owner = String(info.params['owner']);

    lookups.push(`users/${owner}`);

    return answerLookup('User', owner);
  });

  const orgLookup = http.get('https://api.github.com/orgs/:owner/installation', (info) => {
    const owner = String(info.params['owner']);

    lookups.push(`orgs/${owner}`);

    return answerLookup('Organization', owner);
  });

  const app = http.get('https://api.github.com/app', (info) => {
    appRequests.push({ authorization: info.request.headers.get('authorization') });

    const answer = appAnswers.shift();

    return answer === undefined
      ? HttpResponse.json({ id: 1, slug: 'fake-app', client_id: 'Iv1.fake' })
      : HttpResponse.json({ message: answer.message }, { status: answer.status });
  });

  const tokens = http.post(
    'https://api.github.com/app/installations/:installationId/access_tokens',
    async (info) => {
      const headers = info.request.headers;
      const installationId = String(info.params['installationId']);

      const text = await info.request.text();

      const body: unknown = text === '' ? null : JSON.parse(text);

      requests.push({
        installationId,
        authorization: headers.get('authorization'),
        accept: headers.get('accept'),
        apiVersion: headers.get('x-github-api-version'),
        body,
      });

      const installation = installations.find((known) => known.id === installationId);

      if (installation === undefined) {
        return HttpResponse.json({ message: 'Not Found' }, { status: 404 });
      }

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
      const repositories = answer.reply.repositories ?? asked.repositories;

      return HttpResponse.json(
        {
          token: answer.token,
          expires_at: new Date(answer.expiresAt()).toISOString(),
          permissions: answer.reply.permissions ?? { ...asked.permissions, metadata: 'read' },
          ...(repositories !== undefined && {
            repositories: repositories.map((repo) => {
              const fullName =
                typeof repo === 'string' ? `${installation.login}/${repo}` : repo.fullName;

              return {
                name: fullName.slice(fullName.indexOf('/') + 1),
                full_name: fullName,
                id: typeof repo === 'string' ? readRepoId(fullName) : repo.id,
              };
            }),
          }),
        },
        { status: 201 },
      );
    },
  );

  return {
    handlers: [app, userLookup, orgLookup, tokens],
    requests,

    // each request for the App itself
    appRequests,

    // each installation lookup, as users/<login> or orgs/<login>
    lookups,

    // from now on, the App is installed on this account, with this installation ID
    install: (login: string, id: string, type: StubAccountType = 'User'): void => {
      installations.push({ id, login, type });
    },

    // from now on, no account has an installation with this ID
    uninstall: (id: string): void => {
      const index = installations.findIndex((installation) => installation.id === id);

      if (index !== -1) {
        installations.splice(index, 1);
      }
    },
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

    // the next request for the App itself gets this status
    refuseApp: (status: number, message = 'A JSON web token could not be decoded'): void => {
      appAnswers.push({ status, message });
    },

    // from now on, GitHub answers this full name with the repo of this ID, as when a repo is
    // renamed and its old name goes to another repo
    giveName: (fullName: string, id: number): void => {
      repoIds.set(fullName.toLowerCase(), id);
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
