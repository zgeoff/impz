# Scoped GitHub App tokens

- **Decision records:** [0004](../decisions/0004-github-app-roles-are-secrets.md)

An agent's step in an imp gets only the GitHub access it needs: triage reads every repo, and a build
writes to one. Each `github-app` secret holds one role's permission set, each grant of it names the
repos it covers, and the broker mints an installation token for that pair on demand. A token covers
only its repos for git, REST and GraphQL alike, so `gh pr` and `gh issue` work under a narrow grant,
which a path filter on `/graphql` can't give.

## Shape

```mermaid
flowchart LR
  caller[a client or impz grant] -->|"grants.add with scope"| impd
  impd -->|"the imp's grant: secret, generation, scope"| term
  guest[agent in the imp] -->|"CONNECT api.github.com"| term[TLS terminator]
  term -->|"read(secret, scope)"| cache[installation token cache]
  cache -->|"miss: JWT, permissions, repositories"| mint[GitHub token endpoint]
  term -->|"request with the scoped token"| github[GitHub]
```

## Contracts

### A role's permission set

```sh
impz secret add gh-build --kind github-app --client-id Iv1.0123456789abcdef --installation-id 4242 \
  --permissions contents=write,pull_requests=write,issues=write < app-private-key.pem
```

```ts
// @impz/api. …existing fields of GithubAppConfigSchema
type GithubAppConfig = {
  clientId: string;
  installationId: string;
  // left out: every permission the App has. Part of the binding, so a change is a rebind.
  // Keys match /^[a-z][a-z_]*$/, at most 64 of them; impd keeps no list of GitHub's names.
  permissions?: Record<string, 'read' | 'write' | 'admin'>;
};

// what secrets.list shows for a github-app secret, in place of expiresAt and refreshedAt
type GithubAppState = GithubAppConfig & {
  status: 'pending' | 'ready' | 'failed'; // the outcome of the last mint of any scope
  lastMintAt: Date | null;
  error: string | null; // GitHub's status and message, and the scope, from the last failed mint
};

// secret add when the test mint fails
// → BAD_REQUEST, data: { reason: 'mint_failed', status: 422 }   GitHub answered 4xx
// → BAD_GATEWAY, data: { reason: 'mint_failed', status: null }  GitHub answered 5xx or not at all
```

### A grant's scope

```ts
await impd.grants.add({
  name: 's42-build',
  secret: 'gh-build',
  scope: { kind: 'github-app', repositories: ['widgets'] }, // or repositories: 'all'
  generation: '7', // the generation secrets.list showed
});
// → {}

await impd.grants.list({ name: 's42-build' });
// → [{ secret: 'gh-build', filter: null,
//      scope: { kind: 'github-app', repositories: ['widgets'] } }]
```

```ts
// @impz/api. A union keyed by the secret's kind; a later kind adds a member.
type GrantScope = GithubAppScope;

type GithubAppScope = {
  kind: 'github-app';
  // bare names in the installation's account, such as 'widgets'; 1 to 500 of them
  repositories: 'all' | string[];
};

// …existing fields of grants.add's input
type GrantAddInput = {
  name: ImpRef;
  secret: string;
  filter?: GrantFilter | null;
  generation?: string;
  scope?: GrantScope;
};

// grants.list's output, in place of a list of names
type GrantEntry = { secret: string; filter: GrantFilter | null; scope: GrantScope | null };
```

```sh
impz grant s42-build gh-build --repos widgets
impz grant s42-triage gh-read --repos all
```

### Moves and backups

```ts
// move header and backup manifest. …existing fields: grants (names), filteredGrants
// A list of its own, because an impd before 9.0.0 reads grants and filteredGrants only,
// so it drops a scoped grant instead of granting the whole installation.
type ScopedGrant = {
  secret: string;
  filter: GrantFilter | null;
  scope: GrantScope;
  permissions: Record<string, 'read' | 'write' | 'admin'> | null; // the source secret's set
};
// scopedGrants: ScopedGrant[], default []
```

### The token cache

```ts
const token = await tokens.read(secret, scope);
// → { kind: 'token', value: 'ghs_…', expiresAt: new Date('2026-12-10T02:00:00Z') }
//   or { kind: 'failed', status: 422, error: 'permissions: actions is not granted' }

// network/broker. Adapter: GitHub's POST /app/installations/{id}/access_tokens; a fake for tests.
interface InstallationTokens {
  read(secret: SecretRecord, scope: GrantScope): Promise<MintedToken | MintFailure>;
  drop(secret: SecretRecord, scope: GrantScope, value: string): void; // after an upstream 401
}
```

### Strict inputs

An impd that drops a field it doesn't know would drop `scope` or `permissions` and grant the whole
installation. Every input refuses unknown fields instead.

```ts
await impd.grants.add({
  name: 's42-build',
  secret: 'gh-build',
  scopes: { kind: 'github-app', repositories: 'all' },
});
// → BAD_REQUEST: unrecognized key "scopes"
```

## Constraints

**Minting**

- The cache key is the secret's name, its generation and its scope with the repo names sorted, so a
  token minted for one key never serves a request under another.
- impd serves a cached token only while it has more than 10 minutes left, and otherwise mints a new
  one.
- Requests that arrive together for one key share one mint.
- After a failed mint, impd answers each request for that key with a 502 that carries GitHub's
  status and message for 30 seconds, and calls GitHub for it again only after that.
- When the upstream answers 401 to a request without a body, impd drops that token, mints once more
  and sends the request again once. A 401 forces a new mint for one key at most once in 5 minutes;
  inside that window the 401 goes back to the guest.
- A mint for `repositories: 'all'` sends no `repositories` field. impd never sends an empty
  `repositories` list.
- A mint sends the secret's `permissions` when the secret has them, and no `permissions` field
  otherwise.
- impd never writes an installation token to disk. The value file of a `github-app` secret holds the
  private key and the outcome of the last mint.
- Every mint, of any scope, writes its outcome to the secret's status. A failure's `error` names the
  scope.
- At start, impd rewrites each `github-app` value file that holds an installation token, without the
  token.
- When a failed mint leaves no token to add, the terminator records a refused request with the
  reason `mint-failed`.
- A rebind or a removal of the secret stops every token under the old generation from serving a
  request.

**Secrets**

- `secret add` and `secret add --replace` of a `github-app` secret mint a test token with the new
  key and permissions, with no `repositories` field. When the test mint fails, impd stores nothing
  and answers with GitHub's status and message.
- `impz secret refresh` of a `github-app` secret mints a test token, records the outcome, and exits
  1 unless the status is `ready`.
- The OAuth refresher handles only `oauth` secrets.

**Grants**

- A grant of a `github-app` secret without `scope` fails with `BAD_REQUEST`, and its message names
  `scope`.
- A grant with `scope` on a secret of another kind, or with a `scope.kind` that differs from the
  secret's kind, fails with `BAD_REQUEST` naming both kinds.
- A repo name holds only letters, digits, `.`, `_` and `-`, up to 100 characters. A name with a `/`
  fails with a message that says to drop the owner.
- Every grant call sets the scope it sends; a grant again replaces the old scope.
- The path filter, when a grant has one, applies on top of the scope.
- The migration to 9.0.0 sets `scope` to `'all'` on each existing grant of a `github-app` secret.
- A fork copies each grant's scope unchanged.

**Moves and backups**

- A move or a backup puts each grant that has a scope in `scopedGrants` only, never in `grants` or
  `filteredGrants`.
- A restore of a `github-app` grant that has no scope, from a backup or a move made before 9.0.0,
  restores it with `repositories: 'all'`.
- A restore skips a scoped `github-app` grant, and reports it skipped, when the target's secret of
  that name has a permission set other than the source's.
- impd reads the move header and the backup manifest without refusing fields it doesn't know.

**Clients**

- The CLI and the Pulumi provider carry `permissions` on a `github-app` secret and `scope` on a
  grant. The Pulumi provider treats a change of `permissions` as a binding change, which needs a
  rebind.
- `system.features` reports `grantScopes: true`. The CLI and the Pulumi provider check it before
  they send `permissions` or `scope`.

**Inputs**

- Every procedure input refuses a field it doesn't define, with `BAD_REQUEST` naming the field.
  Outputs keep accepting fields a client doesn't know.
- A contract test fails on a procedure whose input schema accepts unknown fields.

## Decisions

- **Each role is a `github-app` secret with its own permission set, and a grant names only repos.**
  [0004](../decisions/0004-github-app-roles-are-secrets.md)
- **The scope is a field of its own, a union keyed by the secret's kind.** A grant's shape stays the
  same for every kind of secret, and a later kind adds a member to the union.
- **A grant of a `github-app` secret always carries a scope.** A forgotten scope fails loudly, and
  never keeps or widens an old one.
- **The broker mints tokens on demand and keeps them in memory.** One stored token per scope would
  need a value file, a lock and a backoff entry per scope in the refresher.
- **Every procedure input refuses unknown fields.** An older impd then refuses a field that narrows
  a credential, instead of dropping it and granting more.
- **The work ships in 9.0.0,** so the grant scope, the change to `grants.list`, the change to a
  `github-app` secret's state in `secrets.list`, the `mint-failed` refusal and the strict inputs
  break older clients in one release.

## Designer's calls and assumptions

- **impd checks only the shape of a permission set.** GitHub knows which permissions the
  installation has and adds names over time. A copy of its list in impd would drift.
- **A failed mint is remembered for 30 seconds per key.** Without it, every request on a failing key
  calls GitHub.
- **A 401 forces a mint at most once in 5 minutes per key,** the floor the OAuth refresher keeps
  today. Without it, a guest that keeps hitting an endpoint that answers 401 mints a token per
  request.
- **A restore compares permission sets.** A target secret with wider permissions would otherwise
  widen the grant without anyone seeing it.
- **Assumes GitHub refuses a permission the installation lacks with an error at mint time.**
  GitHub's docs say a token can't get a permission the App lacks, and list 422 among the codes
  without tying it to that case. Before building the test mint, the builder mints with a permission
  the test App lacks. When GitHub instead mints a token without that permission, the test mint
  compares the `permissions` in GitHub's answer with the request and fails on a difference.
- **Assumes a token scoped to one repo is refused on another repo over GraphQL and git.** GitHub's
  docs say the token covers only the repositories it lists. Before building the grant scope, the
  builder runs `gh pr list` and `git ls-remote` against a second repo of the test installation under
  a token scoped to one. When either succeeds, the builder stops and reports to the owner.

## Accepted risks

- **The first request on a scope after a restart, or after its token expires, waits for a mint.** It
  reaches the agent as latency once an hour per scope, and nothing fails.
- **Each role's secret holds its own copy of the App's private key.** When the owner rotates the key
  and misses a copy, that role's next mint fails with GitHub's error, which `secret ls` shows. The
  owner fixes it with one `--replace`.
- **A token that may grant a secret may grant it on any repo.** Only the owner's own clients hold
  such tokens. Limits on a token's grants belong to the child-tokens work.
- **A GitHub outage longer than a cached token's remaining life fails requests.** The agent sees the
  502 with GitHub's error, and the next mint after the outage succeeds.
- **One failing scope marks the whole secret `failed` in `secret ls`.** The owner sees the scope in
  the error, and the next successful mint of any scope sets it back to `ready`.

## Builder decides

- The names of internal functions, files and the migration.
- How the terminator and the 401 retry tell one token from the next.
- Where the failure memory and the share of one mint live.
- The wording of each error message.
- How `impz secret ls` and `impz grant ls` lay out permissions and scopes.

## Out of scope

- A permission set on a grant. A new role is a new secret.
- A shared layer for every kind of credential the broker derives. The scope union is the only place
  a later kind plugs in.
- Narrowing which repos a token may grant on.
- Egress rules for `box` imps, which keep their own method and path rules.
- Changes to `oauth` secrets beyond leaving the refresher to them.

## Open questions

- **For the owner: which GitHub App and installation the builder checks the two assumptions
  against.** Until then, the builder builds against the fake token endpoint and runs the checks
  before the PR that needs them merges.
