import { hasScope } from '@impz/api';
import type { Scope } from '@impz/api';
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { ignoreRejection } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { buildClockAfter } from './after';
import type { After } from './after';
import type { CallRegistry } from './create-call-registry';
import { findCallerAuth } from './create-caller-auth';
import type { McpCaller } from './create-caller-auth';
import type { CommandStore } from './exec/create-command-store';
import { buildClockRepeat } from './repeat';
import type { Repeat } from './repeat';
import type { Tool, ToolCallRunner } from './tools/define-tool';
import { TOOLS } from './tools/tools';

// Newest first: the SDK answers a client that asks for another version with
// the first one.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'];
const PROGRESS_INTERVAL_MS = 15_000;
const KILL_GRACE_MS = 2000;

export interface ImpServerOptions {
  readonly version: string;

  // Times the progress notifications and the kill grace of a long call, unless `repeat` and `after`
  // are set.
  readonly clock: Clock;
  readonly progressIntervalMs?: number;
  readonly killGraceMs?: number;
  readonly repeat?: Repeat;
  readonly after?: After;

  // Aborts when the server stops, with the error that a call it cuts answers.
  readonly stopping?: AbortSignal;

  // Defaults to stderr, because stdout carries a stdio transport's messages.
  readonly printError?: (message: string, error: unknown) => void;
}

export function createImpServer(
  options: Readonly<ImpServerOptions>,
  caller: Readonly<McpCaller>,
  calls: Readonly<CallRegistry>,
  commands: CommandStore,
): McpServer {
  const progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;

  // A zero interval schedules each tick at the time of the last, so a clock's advance never ends.
  if (!Number.isFinite(progressIntervalMs) || progressIntervalMs <= 0) {
    throw new RangeError(
      `progressIntervalMs must be a positive number of milliseconds, got ${String(progressIntervalMs)}`,
    );
  }

  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const repeat = options.repeat ?? buildClockRepeat(options.clock);
  const after = options.after ?? buildClockAfter(options.clock);
  const printError = options.printError ?? console.error;

  const server = new McpServer(
    { name: 'imp', title: 'imp', version: options.version },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: buildInstructions(caller),
      supportedProtocolVersions: [...PROTOCOL_VERSIONS, ...MODERN_PROTOCOL_VERSIONS],
    },
  );

  // The SDK's own answer to an unknown method does not name the method.
  server.server.fallbackRequestHandler = (request) =>
    Promise.reject(
      new ProtocolError(ProtocolErrorCode.MethodNotFound, `unknown method: ${request.method}`),
    );

  // The SDK lists every registered tool to every caller.
  server.server.setRequestHandler('tools/list', (_request, ctx) => {
    const scope = (findCallerAuth(ctx.http?.authInfo)?.caller ?? caller).scope;

    return {
      tools: TOOLS.filter((tool) => hasScope(scope, tool.scope)).map((tool) => tool.definition),
    };
  });

  const makeCallRunner =
    (tool: Readonly<Tool>): ToolCallRunner =>
    async (ctx, call) => {
      const id = ctx.mcpReq.id;
      const auth = findCallerAuth(ctx.http?.authInfo);
      const requestCaller = auth?.caller ?? caller;

      auth?.onCallStart();

      // The SDK drops a cancelled request's answer, so a call that cannot be
      // cancelled gets its own controller, which only the gate aborts.
      const abort = new AbortController();

      const waitSignal =
        options.stopping === undefined
          ? abort.signal
          : AbortSignal.any([abort.signal, options.stopping]);

      const done = Promise.withResolvers<void>();

      const stopCall = (): void => {
        abort.abort(ctx.mcpReq.signal.reason);
      };

      // The SDK checks the arguments before this runs, and a cancel can land
      // during that check.
      if (ctx.mcpReq.signal.aborted) {
        stopCall();
      }

      ctx.mcpReq.signal.addEventListener('abort', stopCall, { once: true });
      calls.add(id, { abort, cancellable: tool.cancellable, done: done.promise });

      const stopProgress = startProgress(ctx, {
        clock: options.clock,
        intervalMs: progressIntervalMs,
        repeat,
        signal: abort.signal,
      });

      try {
        return await call({
          commands,
          canExec: hasScope(requestCaller.scope, 'exec'),
          owner: requestCaller.key ?? 'stdio',
          ends: requestCaller.ends ?? null,
          client: requestCaller.client,
          guard: requestCaller.guard,
          signal: abort.signal,
          waitSignal,
          killGraceMs,
          after,
        });
      } catch (error) {
        // The SDK drops a cancelled call's answer.
        if (!abort.signal.aborted || !tool.cancellable) {
          printError('impz mcp: request failed:', error);
        }

        return { content: [{ type: 'text', text: 'internal error' }], isError: true };
      } finally {
        stopProgress();

        ctx.mcpReq.signal.removeEventListener('abort', stopCall);
        calls.remove(id);
        done.resolve();
        auth?.onCallEnd();
      }
    };

  for (const tool of TOOLS) {
    tool.register(server, makeCallRunner(tool));
  }

  return server;
}

// A client reads the instructions as what the server can do, so a narrower
// scope says what it lacks rather than offering tools it hides.
const SCOPE_GUIDES: Readonly<Record<Scope, string>> = {
  read: 'You can inspect computers, images and checkpoints.',
  exec: 'You can also run commands, work with files and put computers to sleep.',
  manage:
    'Checkpoint before risky changes. Fork to try alternatives. Destroy only computers you no longer need.',
};

function buildInstructions(caller: Readonly<McpCaller>): string {
  return `You can use ${caller.guard.summary}. Imps are persistent Linux computers that sleep when idle and wake on use. ${SCOPE_GUIDES[caller.scope]}`;
}

interface ProgressOptions {
  readonly clock: Clock;
  readonly intervalMs: number;
  readonly repeat: Repeat;
  readonly signal: Readonly<AbortSignal>;
}

// Progress notifications let a client keep its own timeout from ending a long
// call.
function startProgress(ctx: ServerContext, options: Readonly<ProgressOptions>): () => void {
  // oxlint-disable-next-line no-underscore-dangle -- MCP names the field _meta
  const token = ctx.mcpReq._meta?.progressToken;

  if (token === undefined) {
    return () => {};
  }

  const started = options.clock.now();
  let progress = 0;

  const stopTimer = options.repeat(options.intervalMs, () => {
    progress += 1;

    const seconds = Math.round((options.clock.now() - started) / 1000);

    ignoreRejection(
      ctx.mcpReq.notify({
        method: 'notifications/progress',
        params: {
          progressToken: token,
          progress,
          message: `still running after ${String(seconds)} s`,
        },
      }),
      'a client that hung up waits for no progress',
    );
  });

  const stop = (): void => {
    stopTimer();

    options.signal.removeEventListener('abort', stop);
  };

  options.signal.addEventListener('abort', stop, { once: true });

  return stop;
}
