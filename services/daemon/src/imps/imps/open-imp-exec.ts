import type { SessionInfo } from '@impz/agent-protocol';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { Principal } from '../../platform/principal/types';
import type { AgentFeature } from '../../vm/agent-client/build-agent-outdated-error';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import type { AgentExecRequest, ExecStream } from '../../vm/agent-client/exec-stream';
import { sendActivity } from '../../vm/agent-client/send-agent-request';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { checkBrokerAttach, checkOpenedSession } from '../exec/check-broker-attach';
import {
  buildBrokerNotReadyError,
  checkBrokerReady,
  isBrokerRequired,
} from '../exec/check-broker-ready';
import { mergeEnv } from '../exec/merge-env';
import { dialImpAgent } from './dial-imp-agent';
import type { ImpClock, ImpGuest, ImpHost, ImpMemory, ImpVms } from './imp-context';
import { requireFeature } from './require-feature';
import { findSessionLogImp } from './session-logs/find-session-log-imp';
import { withColdBoots } from './with-cold-boots';
import { withConnectFailure } from './with-connect-failure';

interface WaitOptions {
  readonly signal?: AbortSignal;
}

interface ExecParts {
  readonly context: ImpHost & ImpClock & ImpVms & ImpMemory & ImpGuest;
  readonly turns: {
    readonly withImp: <T>(
      target: ImpTarget,
      action: (imp: HeldRecord) => Promise<T>,
      options?: WaitOptions,
    ) => Promise<T>;
  };
}

interface OpenImpExecOptions {
  readonly request: AgentExecRequest;
  readonly feature: AgentFeature | undefined;
  readonly paths: ImpPaths;
  readonly imp: ImpRecord;
  readonly signal?: AbortSignal | undefined;

  // the principal behind the call, which the imp's turn checks once it is held
  readonly caller?: Readonly<Principal> | undefined;
}

export function openImpExec(
  parts: ExecParts,
  options: OpenImpExecOptions,
): Promise<ExecStream | null> {
  const context = parts.context;
  const turns = parts.turns;
  const request = options.request;
  const feature = options.feature;
  const paths = options.paths;
  const requiresBroker = isBrokerRequired(request.require);

  if (requiresBroker && request.outer === true) {
    throw buildBrokerNotReadyError('an exec in the agent gets no broker variables');
  }

  if (request.session !== undefined) {
    requireFeature(paths, 'sessions');
  }

  if (feature !== undefined) {
    requireFeature(paths, feature);
  }

  if (request.dropSysAdmin === true) {
    requireFeature(paths, 'drop-sys-admin');
  }

  if (request.outer === true) {
    requireFeature(paths, 'outer-exec');

    return withConnectFailure({ imp: options.imp.name, op: 'exec.outer' }, () =>
      openExecStream(dialImpAgent(context.vms, options.imp), request, { signal: options.signal }),
    );
  }

  const startWithBroker = async (target: ImpRecord): Promise<ExecStream> => {
    const dial = dialImpAgent(context.vms, target);

    const broker = await withConnectFailure({ imp: target.name, op: 'exec' }, () =>
      context.readExecEnv(target, dial),
    );

    const base = broker.kind === 'ready' ? broker.env : [];
    const env = mergeEnv(base, request.env ?? []);

    if (requiresBroker) {
      const refused = checkBrokerReady(broker, env);

      if (refused !== null) {
        throw refused;
      }

      await requireSameBoot(context, target);
    }

    const session = request.session;
    const listed: SessionInfo[] = [];

    if (requiresBroker && session !== undefined) {
      const activity = await withConnectFailure({ imp: target.name, op: 'exec' }, () =>
        sendActivity(dial),
      );

      listed.push(...activity.sessions);

      const refused = await checkBrokerAttach(context.db, {
        impId: target.id,
        name: session,
        resumeGeneration: request.resumeFrom?.executionGeneration,
        sessions: listed,
      });

      if (refused !== null) {
        throw refused;
      }
    }

    options.signal?.throwIfAborted();

    const opening = withConnectFailure({ imp: target.name, op: 'exec' }, () =>
      openExecStream(
        dial,
        {
          ...request,
          ...(env.length > 0 && { env }),
        },
        { signal: options.signal },
      ),
    );

    if (session === undefined) {
      return opening;
    }

    const openNoted = async (): Promise<ExecStream> => {
      const stream = await opening;

      if (!requiresBroker) {
        return stream;
      }

      const refused = await checkOpenedSession(context.db, {
        impId: target.id,
        name: session,
        stream,
        sessions: listed,
      });

      if (refused !== null) {
        stream.close();
        throw refused;
      }

      return stream;
    };

    return withColdBoots(context, target, openNoted()).then((stream) => {
      startNewLogTap(context, target, stream);

      return stream;
    });
  };

  if (!requiresBroker) {
    return startWithBroker(options.imp);
  }

  const wait = options.signal === undefined ? {} : { signal: options.signal };

  return turns.withImp(
    {
      kind: 'resolved',
      imp: options.imp,
      ...(options.caller !== undefined && { caller: options.caller }),
    },
    (locked) => {
      options.signal?.throwIfAborted();

      // A forced sleep can end the use before the broker gets the turn.
      // Return to the opener for a new use on this ID before preparing the next VM.
      if (locked.state !== 'running' || locked.vmId !== options.imp.vmId) {
        return Promise.resolve(null);
      }

      return startWithBroker(locked);
    },
    wait,
  );
}

async function requireSameBoot(context: ImpHost, imp: ImpRecord): Promise<void> {
  const fresh = await readImpById(context.db, imp.id);

  if (fresh?.state !== 'running' || fresh.vmId !== imp.vmId) {
    throw buildBrokerNotReadyError('the imp booted again after the broker CA step');
  }
}

// A new logged session is tapped at once, while the agent's ring buffer still
// holds its first output.
function startNewLogTap(
  context: ImpVms & ImpGuest,
  imp: Readonly<ImpRecord>,
  stream: Readonly<ExecStream>,
) {
  const output = stream.output;

  if (
    stream.created &&
    stream.session !== null &&
    output?.continuity === 'offsets' &&
    output.log?.enabled === true
  ) {
    context.sessionLogs.tapNow(findSessionLogImp(context, imp), {
      name: stream.session,
      executionGeneration: output.executionGeneration,
      bootId: output.bootId,
    });
  }
}
