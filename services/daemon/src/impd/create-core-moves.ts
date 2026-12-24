import { isOneOf } from '@zgeoff/std';
import { catchRefusal } from '../core/front/catch-refusal';
import { createCore } from '../core/front/create-core';
import { getOpenTrx } from '../core/front/create-transactions';
import { isRefused } from '../core/is-refused';
import { toCoreImpID } from '../core/to-core-imp-id';
import type { Ask, Refused } from '../core/types';
import { createCheckpoints } from '../features/checkpoints/create-checkpoints';
import { createMoves } from '../features/moves/create-moves';
import type { PeerCall } from '../features/moves/types';
import type { PeerRanges } from '../imp-ops/moves/build-peer-ranges';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { MoveService } from '../imp-ops/moves/move-service';
import { requireHostUrl } from '../imp-ops/moves/require-host-url';
import { sendToPeer } from '../imp-ops/moves/send-to-peer';
import type { PeerDeps } from '../imp-ops/moves/send-to-peer';
import type { Imps } from '../imps/imps/imp-service';
import { readTrustedIssuer, readTrustedIssuerByName } from '../platform/db/list-trusted-issuers';
import { formatImpTarget } from '../platform/db/read-imp-by-target';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../platform/db/require-approved-placement';
import { requireLiveCaller } from '../platform/db/require-live-caller';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import type { StoppableWait } from '../platform/process/create-stoppable-wait';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { TICKET_CALL_PREFIX } from '../surface/moves/respond-ticket-call';
import type { TicketCalls } from '../surface/moves/respond-ticket-call';
import type { GovernedImps } from './create-impd-imps';
import type { ImpdStorage } from './create-impd-storage';
import { createLegacyParts } from './create-legacy-parts';
import type { ImpdDeps } from './impd-deps';

const PEER_CALLS: readonly PeerCall[] = ['check', 'open', 'index', 'accept', 'done', 'drop'];
const FILE_IDLE_MS = 60_000;

interface CoreMovesParts {
  readonly storage: Pick<ImpdStorage, 'storageGate' | 'diskBudget'>;
  readonly imps: Imps;
  readonly governed: Pick<GovernedImps, 'artifacts'>;
  readonly peer: PeerDeps;
  readonly ranges: Pick<PeerRanges, 'isAllowed'>;
  readonly wait: StoppableWait['wait'];
}

export interface CoreMoves
  extends Pick<SetMoveSend, 'sendSet'>, Pick<MoveService, 'readStatus' | 'abort'> {
  readonly calls: TicketCalls;
  readonly start: () => Promise<void>;
}

// Builds the core and the moves on it, beside the moves that impd has today
export function createCoreMoves(
  deps: Readonly<ImpdDeps>,
  parts: Readonly<CoreMovesParts>,
): CoreMoves {
  const now = deps.clock.now;

  const core = createCore({
    db: deps.db,
    imps: {
      imps: parts.imps,
      storage: deps.storage,
      artifacts: parts.governed.artifacts,
      now,
    },
    files: {
      storage: deps.storage,
      artifacts: parts.governed.artifacts,
      storageGate: parts.storage.storageGate,
      diskBudget: parts.storage.diskBudget,
    },

    // an imp holds its own checkpoints under its ID, from before there were features
    pickLegacyHolder: (feature, key) => (feature === 'checkpoints' ? `imp:${key}` : null),
  });

  const requirePeer = async (issuer: string) => {
    const host = await readTrustedIssuer(deps.db, issuer);

    if (host === null || host.url === null) {
      throw new Error(`${issuer} is not a trusted host with a URL here`);
    }

    return { peer: requireHostUrl(parts.ranges, host.url), issuer };
  };

  const moves = createMoves({
    ...core,
    readPeerIssuer: async (to) => {
      const host = to.startsWith('host:')
        ? await readTrustedIssuer(deps.db, to)
        : await readTrustedIssuerByName(deps.db, to);

      return host?.issuer ?? null;
    },
    callPeer: async (issuer, call, ask) => {
      const target = await requirePeer(issuer);

      const response = await sendToPeer(parts.peer, {
        ...target,
        path: `${TICKET_CALL_PREFIX}${call}`,
        init: { body: JSON.stringify(ask) },
      });

      if (!response.ok) {
        throw new Error(`${call}: ${issuer} answered ${String(response.status)}`);
      }

      return response.json();
    },
    readPeer: async (issuer, file) => {
      const target = await requirePeer(issuer);

      const response = await sendToPeer(parts.peer, {
        ...target,
        path: `${TICKET_CALL_PREFIX}file`,
        init: { body: JSON.stringify(file) },
        stream: { sha256Hex: file.digest.slice('sha256:'.length), idleMs: FILE_IDLE_MS },
      });

      if (!response.ok || response.body === null) {
        throw new Error(`file: ${issuer} answered ${String(response.status)}`);
      }

      return response.body;
    },
    checkRoom: () =>
      catchRefusal(async () => {
        await parts.storage.diskBudget.checkRoom(0);

        return null;
      }),
    runSoon: (label, work) => {
      deps.background.run(label, work);
    },
    wait: parts.wait,
    createID: () => Bun.randomUUIDv7(),
    now,
    writeLog: (message, values) => {
      getImpdLogger('move').warning(message, values);
    },
  });

  const features = [createCheckpoints(core), ...createLegacyParts(), moves.feature];

  return {
    start: () => core.start(features),
    sendSet: async (target, to, guard) => {
      await guard?.();

      const answer = await moves.send(toAsk(target, now), to);

      return requireAnswer(answer);
    },
    readStatus: (target) =>
      target.kind === 'resolved'
        ? moves.readStatus(toCoreImpID(target.imp.id))
        : Promise.resolve({ state: null, set: null }),
    abort: async (target, guard) => {
      await guard?.();

      const answer = await moves.abort(toAsk(target, now).id);

      return requireAnswer(answer);
    },
    calls: {
      answer: (peer, call, ask) =>
        isOneOf(call, PEER_CALLS) ? moves.answerPeer(peer, call, ask) : Promise.resolve(null),
      readFilePath: moves.readFilePath,
    },
  };
}

function toAsk(target: ImpTarget, now: () => number): Ask {
  if (target.kind !== 'resolved') {
    throw buildNotFoundError('imp', formatImpTarget(target));
  }

  return {
    id: toCoreImpID(target.imp.id),
    by: (trx, imp) =>
      catchRefusal(async () => {
        await requireLiveCaller(getOpenTrx(trx).db, target.caller, now());

        if (target.approved !== undefined) {
          requireApprovedPlacement(imp, target.approved);
        }

        return null;
      }),
  };
}

function requireAnswer<T>(answer: T | Refused): T {
  if (isRefused(answer)) {
    throw answer.cause instanceof ImpdError
      ? answer.cause
      : new ImpdError(answer.code, { message: answer.message, data: answer.data });
  }

  return answer;
}
