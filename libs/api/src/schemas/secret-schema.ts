import * as z from 'zod';
import { ImpRefSchema } from './imp-ref-schema';
import { NameSchema } from './name-schema';
import { BasicUserSchema } from './public-auth-schema';

// impd keeps each value in a file named for the secret, so a name is never a
// path or a flag.
export const SecretNameSchema = NameSchema;

// Every API token is printable ASCII, and a value with CR or LF could split
// the header impd sets from it.
const PrintableSchema = z.string().regex(/^[!-~]+$/u, 'must be printable ASCII without spaces');

export const SecretValueSchema = PrintableSchema.min(1).max(8192);

/* @internal */
export const BrokerHostSchema = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{0,62}$/u,
    'must be a lowercase hostname such as api.example.com',
  );

const BrokerUpstreamSchema = z
  .string()
  .max(2048)
  .transform((value, context) => {
    const url = URL.parse(value);

    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      context.addIssue({ code: 'custom', message: 'must be an http or https URL' });

      return z.NEVER;
    }

    if (url.username !== '' || url.password !== '') {
      context.addIssue({ code: 'custom', message: 'must not hold a user name or password' });

      return z.NEVER;
    }

    if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
      context.addIssue({ code: 'custom', message: 'must not have a query or a fragment' });

      return z.NEVER;
    }

    if (url.pathname !== '/') {
      context.addIssue({ code: 'custom', message: 'must be an origin with no path' });

      return z.NEVER;
    }

    return url.origin;
  });

// Some frameworks run the method one of these names in place of the
// request's own, so on a filtered grant they could turn an allowed POST into
// a method the filter refused.
export const METHOD_OVERRIDE_HEADERS: readonly string[] = [
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
];

// The header the broker sets to name the imp to a service. A guest never
// sends it through a rule, and the broker removes the guest's copies.
export const IDENTITY_HEADER = 'imp-identity';

export const BrokerRuleSchema = z.object({
  host: BrokerHostSchema,
  header: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/u, 'must be a lowercase header name such as authorization')
    .superRefine((header, context) => {
      if (METHOD_OVERRIDE_HEADERS.includes(header)) {
        context.addIssue({
          code: 'custom',
          message: `must not be ${header}, which overrides the request's method`,
        });
      }

      if (header === IDENTITY_HEADER) {
        context.addIssue({
          code: 'custom',
          message: `must not be ${header}, which the broker sets to name the imp`,
        });
      }
    }),
  scheme: z.enum(['bearer', 'basic', 'raw']),
  user: BasicUserSchema.optional(),
  upstream: BrokerUpstreamSchema.optional(),

  // true: the broker adds a signed Imp-Identity token to each request it sends
  // for this host. Part of the secret's binding.
  identity: z.literal(true).optional(),
});

// The lenient schemas read a stored secret, and the strict ones a procedure's input.
export const BrokerRuleInputSchema = BrokerRuleSchema.strict();

export type BrokerRule = z.infer<typeof BrokerRuleSchema>;

export const SecretPresetSchema = z.enum(['github', 'anthropic', 'npm']);

export type SecretPreset = z.infer<typeof SecretPresetSchema>;

// An `oauth` secret holds a refresh token that impd trades for access tokens, and a `github-app`
// secret a GitHub App's private key, which it trades for installation tokens. The `oauth` ApiActor
// of an audit row is a caller that signed in through impd's own OAuth server.
export const SecretKindSchema = z.enum(['static', 'oauth', 'github-app']);

export type SecretKind = z.infer<typeof SecretKindSchema>;

export const OAuthConfigSchema = z.object(
  {
    tokenUrl: z.url({ protocol: /^https$/u }).max(2048),
    clientID: PrintableSchema.min(1).max(256),
    tokenFormat: z.enum(['json', 'form']).default('form'),
  },
  {
    error: (issue) => (issue.input === undefined ? 'needs a token URL and a client id' : undefined),
  },
);

export const OAuthConfigInputSchema = OAuthConfigSchema.strict();

export type OAuthConfig = z.infer<typeof OAuthConfigSchema>;

const MAX_GITHUB_PERMISSIONS = 64;

// A record parse drops an own `__proto__` key, which would leave a permission out of the set the
// caller meant, so the check runs on the input before the parse. impd keeps no list of GitHub's
// permission names: GitHub knows which ones the installation has and adds names over time.
const GithubPermissionsSchema = z
  .custom<unknown>(
    (permissions) =>
      typeof permissions !== 'object' ||
      permissions === null ||
      !Object.hasOwn(permissions, '__proto__'),
    'a permission name may not be __proto__',
  )
  .pipe(
    z
      .record(
        z.string().regex(/^[a-z][a-z_]*$/u, 'must be a permission name such as pull_requests'),
        z.enum(['read', 'write', 'admin']),
      )
      .refine((permissions) => {
        const count = Object.keys(permissions).length;

        return count >= 1 && count <= MAX_GITHUB_PERMISSIONS;
      }, `needs 1 to ${MAX_GITHUB_PERMISSIONS} permissions`)
      .readonly(),
  );

export type GithubPermissions = z.infer<typeof GithubPermissionsSchema>;

export const GithubAppConfigSchema = z.object(
  {
    clientID: PrintableSchema.min(1).max(256),

    // left out: every permission the App has. Part of the binding, so a change needs a rebind.
    permissions: GithubPermissionsSchema.optional(),
  },
  {
    error: (issue) => (issue.input === undefined ? 'needs a client id' : undefined),
  },
);

export const GithubAppConfigInputSchema = GithubAppConfigSchema.strict();

export type GithubAppConfig = z.infer<typeof GithubAppConfigSchema>;

// The outcome of the last mint of any imp and scope, or of the last check of the App's key and
// client ID, which an add or a refresh makes. `lastMintAt` is the time of either. `error` holds GitHub's status and impd's own
// words, such as `HTTP 404 from GitHub`, and never GitHub's message, which can name a repo.
const GithubAppStateSchema = GithubAppConfigSchema.extend({
  status: z.enum(['pending', 'ready', 'failed']),
  lastMintAt: z.date().nullable(),
  error: z.string().nullable(),
});

// A GitHub App's private key, as a PEM.
export const GithubAppKeySchema = z
  .string()
  .max(8192)
  .regex(
    /^-----BEGIN (?:RSA )?PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END (?:RSA )?PRIVATE KEY-----\s*$/u,
    'must be a PEM private key',
  );

// Never a token: any token able to list secrets sees this state, so the ID
// token appears only as its claims.
const OAuthStateSchema = OAuthConfigSchema.extend({
  status: z.enum(['pending', 'ready', 'needs_login']),
  expiresAt: z.date().nullable(),
  refreshedAt: z.date().nullable(),
  error: z.string().nullable(),
  idClaims: z.record(z.string(), z.unknown()).readonly().nullable(),
});

export const BROKER_ENV_NAMES: readonly string[] = [
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'GIT_SSL_CAINFO',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
];

// The guest's tools read these names, and some, such as gh, refuse to send a
// request while their variable is unset. A placeholder set after the broker's
// own variables would replace its proxy or its CA.
export const SecretEnvSchema = z
  .array(
    z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]{0,63}$/u, 'must be an upper-case variable name')
      .refine((name) => !BROKER_ENV_NAMES.includes(name), 'must not be a variable the broker sets'),
  )
  .max(16)
  .readonly();

// A secret's value never leaves impd.
export const SecretSchema = z.object({
  name: SecretNameSchema,
  kind: SecretKindSchema,
  rules: z.array(BrokerRuleSchema).readonly(),
  env: SecretEnvSchema,

  imps: z.array(NameSchema).readonly(),
  createdAt: z.date(),

  // Changes when a rebind changes the secret's binding, and stays when a rotation changes only its
  // value. An impd older than secret generations sends none, so a client sees it missing.
  generation: z.string().optional(),

  oauth: OAuthStateSchema.optional(),
  githubApp: GithubAppStateSchema.optional(),
});

export type Secret = z.infer<typeof SecretSchema>;

export const SecretAddedSchema = SecretSchema.extend({
  droppedGrants: z.int().nonnegative().default(0),
});

export type SecretAdded = z.infer<typeof SecretAddedSchema>;

const GrantMethodSchema = z
  .string()
  .regex(/^[A-Z]{1,16}$/u, 'must be an uppercase method such as GET');

// No `%`, because a pattern matches the path as the URL parser leaves it.
const GrantPathSchema = z
  .string()
  .max(512)
  .regex(
    /^(?:\/(?:\*|[A-Za-z0-9._~!$&'()+,;=:@-]*))*(?:\/\*\*)?$/u,
    'must be a path such as /v1/messages, with * for one segment and a last /** for the rest',
  )
  .refine((path) => path.startsWith('/'), 'must start with /');

export const GrantFilterSchema = z
  .object({
    methods: z.array(GrantMethodSchema).min(1).max(16).readonly().optional(),
    paths: z.array(GrantPathSchema).min(1).max(64).readonly().optional(),
  })
  .refine(
    (filter) => filter.methods !== undefined || filter.paths !== undefined,
    'must name methods, paths or both',
  );

// The lenient filter reads a stored one, which a newer impd may have written; a procedure input
// refuses a key that it doesn't define.
export const GrantFilterInputSchema = GrantFilterSchema.strict();

export type GrantFilter = z.infer<typeof GrantFilterSchema>;

const GithubRepoNameSchema = z
  .string()
  .max(100)
  .regex(
    /^[A-Za-z0-9._-]+$/u,
    'a repo name holds only letters, digits, ., _ and -; give the owner in owner, not in the name',
  );

// A GitHub login, of a user or an organization: single hyphens between letters and digits, and for a
// managed user one `_` before the enterprise's short code. impd puts it in a URL path:
// https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/iam-configuration-reference/username-considerations-for-external-authentication
const GithubOwnerSchema = z
  .string()
  .max(39)
  .regex(
    /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:_[A-Za-z0-9]+)?$/u,
    'must be a GitHub user or organization login, such as octo-org',
  );

// A union keyed by the secret's kind; a later kind adds a member. One token covers one
// installation, and one installation one account, so a scope names one owner.
const GithubAppScopeSchema = z.object({
  kind: z.literal('github-app'),

  // the account whose installation of the App mints the token
  owner: GithubOwnerSchema,

  // bare names in the owner's account, such as 'widgets'; all is every repo the owner's
  // installation covers
  repositories: z.union([
    z.literal('all'),
    z.array(GithubRepoNameSchema).min(1).max(500).readonly(),
  ]),
});

export const GrantScopeSchema = GithubAppScopeSchema;

// The lenient scope reads stored data and answers, which a newer impd may have written; a
// procedure input refuses a key that it doesn't define.
export const GrantScopeInputSchema = GithubAppScopeSchema.strict();

export type GrantScope = z.infer<typeof GrantScopeSchema>;

export const GrantSchema = z.object({
  secret: SecretNameSchema,
  filter: GrantFilterSchema.nullable(),

  // null for a secret of a kind that takes no scope, and for a github-app grant from before scopes
  // named their owner, which reaches no repo until it is granted again
  scope: GrantScopeSchema.nullable(),
});

export type Grant = z.infer<typeof GrantSchema>;

const AuditRefusalSchema = z.enum([
  'not-http',
  'not-connect',
  'bad-target',

  'connection-limit',

  'egress-policy',

  'address-refused',

  'wrong-host',

  'websocket',

  'no-grant',

  'outside-filter',

  'mint-failed',
]);

export type AuditRefusal = z.infer<typeof AuditRefusalSchema>;

export const AuditEntrySchema = z.object({
  at: z.date(),
  imp: ImpRefSchema,
  secret: SecretNameSchema,
  method: z.string(),
  host: BrokerHostSchema,
  path: z.string(),

  status: z.int(),
  requestBytes: z.int().nonnegative(),
  responseBytes: z.int().nonnegative(),
  durationMs: z.int().nonnegative(),
});

export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const RefusedRequestSchema = z.object({
  at: z.date(),
  imp: ImpRefSchema,

  method: z.string().nullable(),

  host: z.string().max(253).nullable(),

  path: z.string().nullable(),

  status: z.int(),
  durationMs: z.int().nonnegative(),
  reason: AuditRefusalSchema,

  // why, beyond the reason: for mint-failed, GitHub's status and message
  detail: z.string().nullable(),
});

export type RefusedRequest = z.infer<typeof RefusedRequestSchema>;
