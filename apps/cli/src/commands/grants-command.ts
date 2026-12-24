import { GrantFilterSchema, GrantScopeInputSchema } from '@impz/api';
import type { GrantFilter, GrantScope } from '@impz/api';
import { requireFeatures } from '@impz/client';
import { nameArg } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { formatGrants } from '../output/format-table';
import { secretArg } from './secrets-command';

const addCommand = defineCommand({
  name: 'add',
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
        'github-app: the repos its tokens reach, as owner/name pairs of one owner (octo-org/widgets,octo-org/gadgets), or owner:all for every repo the App’s installation on the owner covers; a github-app secret needs it, and no other kind takes it',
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

      ctx.extensions.impz.print({}, null);
    }),
});

const listCommand = defineCommand({
  name: 'list',
  description:
    'List the secrets granted to an imp, and the methods, paths and repos each grant covers',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      // an impd from before scopes sends no scope for the repos column
      await requireFeatures(client, {
        grantFilters: 'not know the call',
        grantScopes: 'not show which repos each grant covers',
      });

      const grants = await client.grants.details({ name: ctx.values.name });

      ctx.extensions.impz.print(grants, formatGrants);
    }),
});

const removeCommand = defineCommand({
  name: 'remove',
  description: 'Take a secret away from an imp',
  args: { name: nameArg, secret: secretArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.grants.delete({ name: ctx.values.name, secret: ctx.values.secret });

      ctx.extensions.impz.print({}, null);
    }),
});

export const grantsCommand = defineGroup({
  name: 'grants',
  description: 'Which secrets an imp may use',
  subCommands: { list: listCommand, add: addCommand, remove: removeCommand },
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

  const result = GrantScopeInputSchema.safeParse(parseReposFlag(repos));

  if (!result.success) {
    throw new UsageError(`--repos: ${result.error.issues[0]?.message ?? 'not a list of repos'}`);
  }

  return result.data;
}

// `owner:all`, or `owner/name` pairs that share one owner; the schema checks the owner and names
function parseReposFlag(repos: string): Record<string, unknown> {
  const all = /^(?<owner>[^/:]+):all$/u.exec(repos.trim());

  if (all?.groups?.['owner'] !== undefined) {
    return { kind: 'github-app', owner: all.groups['owner'], repositories: 'all' };
  }

  const pairs = repos.split(',').map((pair) => pair.trim().split('/'));

  if (pairs.some((pair) => pair.length !== 2)) {
    throw new UsageError(
      '--repos takes owner/name pairs, such as octo-org/widgets,octo-org/gadgets, or owner:all',
    );
  }

  const owners = new Set(pairs.map(([owner]) => owner?.toLowerCase()));

  if (owners.size > 1) {
    throw new UsageError(
      '--repos names repos of one owner, because one token covers one installation of the App',
    );
  }

  return {
    kind: 'github-app',
    owner: pairs[0]?.[0],
    repositories: pairs.map(([, name]) => name),
  };
}
