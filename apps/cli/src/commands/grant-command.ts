import { GrantFilterSchema, GrantScopeInputSchema } from '@impz/api';
import type { GrantFilter, GrantScope } from '@impz/api';
import { requireFeatures } from '@impz/client';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { secretArg } from './secret-command';

export const grantCommand = defineCommand({
  name: 'grant',
  description: "Let an imp use a secret: the broker adds it to the imp's requests to its hosts",
  args: {
    name: nameArg,
    secret: secretArg,
    methods: {
      type: 'string',
      description:
        'only requests with one of these methods get the secret, comma-separated (GET,HEAD)',
    },
    paths: {
      type: 'string',
      description:
        'only requests to one of these paths get it, comma-separated; * is one segment, a last /** the rest',
    },
    repos: {
      type: 'string',
      description:
        'github-app: the repos its tokens reach, as bare names (widgets,gadgets) in the installation’s account, or all; a github-app secret needs it, and no other kind takes it',
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const filter = buildGrantFilter(ctx.values);
      const scope = buildGrantScope(ctx.values.repos);

      // an older impd drops the scope unread and would grant the whole installation
      if (scope !== undefined) {
        await requireFeatures(client, { grantScopes: 'grant the whole installation' });
      }

      // an older impd drops the filter unread and would grant the whole host
      if (filter !== undefined) {
        await requireFeatures(client, { grantFilters: 'grant the whole host' });
      }

      await client.grants.add({
        name: ctx.values.name,
        secret: ctx.values.secret,
        ...(filter !== undefined && { filter }),
        ...(scope !== undefined && { scope }),
      });
    }),
});

interface GrantFilterArgs {
  readonly methods?: string | undefined;
  readonly paths?: string | undefined;
}

function buildGrantFilter(args: GrantFilterArgs): GrantFilter | undefined {
  if (args.methods === undefined && args.paths === undefined) {
    return undefined;
  }

  const result = GrantFilterSchema.safeParse({
    ...(args.methods !== undefined && { methods: args.methods.split(',') }),
    ...(args.paths !== undefined && { paths: args.paths.split(',') }),
  });

  if (!result.success) {
    const [issue] = result.error.issues;
    const flag = issue?.path[0] === 'methods' ? '--methods' : '--paths';

    throw new UsageError(`${flag}: ${issue?.message ?? 'not a filter'}`);
  }

  return result.data;
}

function buildGrantScope(repos: string | undefined): GrantScope | undefined {
  if (repos === undefined) {
    return undefined;
  }

  const result = GrantScopeInputSchema.safeParse({
    kind: 'github-app',
    repositories: repos === 'all' ? 'all' : repos.split(',').map((name) => name.trim()),
  });

  if (!result.success) {
    throw new UsageError(`--repos: ${result.error.issues[0]?.message ?? 'not a list of repos'}`);
  }

  return result.data;
}
