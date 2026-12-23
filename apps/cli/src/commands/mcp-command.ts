import type { GuardOptions, ImpGuard } from '@impz/mcp';
import packageJson from '../../package.json' with { type: 'json' };
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';

// stdout carries only JSON-RPC messages; anything else goes to stderr
export const mcpCommand = defineCommand({
  name: 'mcp',
  description:
    'Serve imps to a coding agent as MCP tools over stdio. The guard limits which imps the tools touch; it stops mistakes. For a real limit, run it with a scoped token (impz tokens create).',
  args: {
    prefix: {
      type: 'string',
      description: 'touch only imps whose names start with this; new imps get it',
    },
    allow: { type: 'string', description: 'touch these imps too (comma-separated names)' },
    all: { type: 'boolean', description: 'touch every imp on impd' },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      // loaded on use, so other commands do not build its tool schemas
      const mcp = await import('@impz/mcp');

      let guard: ImpGuard;

      try {
        guard = mcp.buildImpGuard(readGuardOptions(ctx.values));
      } catch (error) {
        throw error instanceof mcp.GuardError ? new UsageError(error.message) : error;
      }

      // impd enforces the token's own scope; every tool is listed
      await mcp.runImpStdio(
        { version: packageJson.version, clock: ctx.extensions.impz.io.clock },
        { client, guard, scope: 'manage' },
      );
    }),
});

interface GuardArgs {
  readonly prefix?: string | undefined;
  readonly allow?: string | undefined;
  readonly all?: boolean | undefined;
}

function readGuardOptions(args: Readonly<GuardArgs>): GuardOptions {
  const allow = (args.allow ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');

  return {
    ...(args.prefix !== undefined && { prefix: args.prefix }),
    allow,
    all: args.all === true,
  };
}
