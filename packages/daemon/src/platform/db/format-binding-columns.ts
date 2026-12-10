import type { GithubAppConfig, OAuthConfig } from '@impz/api';

export interface BindingConfig {
  readonly oauth?: OAuthConfig | null | undefined;
  readonly githubApp?: GithubAppConfig | null | undefined;
}

export interface BindingColumns {
  readonly oauth: string | null;
  readonly github_app: string | null;
}

export function formatBindingColumns(binding: Readonly<BindingConfig>): BindingColumns {
  return {
    oauth: formatOAuthConfig(binding.oauth),
    github_app: formatGithubAppConfig(binding.githubApp),
  };
}

function formatOAuthConfig(oauth: Readonly<OAuthConfig> | null | undefined): string | null {
  return oauth === null || oauth === undefined
    ? null
    : JSON.stringify({
        tokenUrl: oauth.tokenUrl,
        clientId: oauth.clientId,
        tokenFormat: oauth.tokenFormat,
      });
}

function formatGithubAppConfig(
  githubApp: Readonly<GithubAppConfig> | null | undefined,
): string | null {
  return githubApp === null || githubApp === undefined
    ? null
    : JSON.stringify({
        clientId: githubApp.clientId,
        installationId: githubApp.installationId,
        ...(githubApp.permissions !== undefined && {
          permissions: Object.fromEntries(
            Object.entries(githubApp.permissions).toSorted(([left], [right]) =>
              left.localeCompare(right),
            ),
          ),
        }),
      });
}
