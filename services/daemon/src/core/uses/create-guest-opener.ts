import { ignoreRejection } from '@zgeoff/std';
import { updateImpActivity, updateImpRequest } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { checkStoredClaim } from '../claims/check-stored-claim';
import { ImpClaimError } from '../claims/imp-claim-error';
import type { AgentDial, VmDriver } from '../drivers/vm/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { HeldRecord } from '../turns/types';
import type { CheckedTarget, RequireCheck } from '../write-imp/ask';
import type { ClaimToken } from '../write-imp/claim';
import { requireTargetCaller } from '../write-imp/require-target-caller';
import type { UseTracker } from './create-use-tracker';
import { dialImpAgent } from './dial-imp-agent';
import { openGuest } from './open-guest';
import { readNotAwakeError } from './read-not-awake-error';
import type { UseRequest } from './types';

interface GuestOpenerDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly requireCheck: RequireCheck;
  readonly tracker: Pick<UseTracker, 'reserve'>;
  readonly turns: Pick<
    ImpTurns,
    'findImp' | 'observeTurn' | 'requireOutsideTransaction' | 'withImp'
  >;
  readonly vms: Pick<VmDriver, 'dialAgent' | 'probeVm'>;

  // starts a held imp from any state, and answers once its guest runs
  readonly startImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

interface GuestUse extends UseRequest {
  // also writes when the imp last had a request
  readonly isRequest?: boolean;

  // ends the wait for a turn, and the use once it is open, but never a wake that began
  readonly signal?: AbortSignal;
  readonly token?: ClaimToken;
}

interface FoundGuest {
  readonly imp: ImpRecord;

  // leads to the VM that the imp runs now, and refuses for an imp that runs none
  readonly dial: AgentDial;
  readonly wokeMs: number | null;

  // lets the count go, once
  readonly end: () => void;
}

// what a "now" finds when there is no guest to open
interface AwayGuest extends FoundGuest {
  readonly available: false;

  // nobody changes the imp, and its VM is not there
  readonly isGone: boolean;
}

type OpenedGuest = (FoundGuest & { readonly available: true }) | AwayGuest;

// Opens a guest, and counts the use from before the first wait, so that an idle sleep which comes
// later sees it and gives up.
export type OpenImpGuest = (
  target: Readonly<CheckedTarget>,
  use: Readonly<GuestUse>,
) => Promise<OpenedGuest>;

export function createGuestOpener(deps: Readonly<GuestOpenerDeps>): OpenImpGuest {
  const turns = deps.turns;

  return async (named, use) => {
    turns.requireOutsideTransaction();

    // The boundary resolves a name once. All reads after the use is counted go by that ID.
    const resolved = named.kind === 'resolved' ? named.imp : await turns.findImp(named);
    const target = { ...named, kind: 'resolved', imp: resolved } as const;
    const id = target.imp.id;
    const countAs = use.countAs;
    const write = use.isRequest === true ? updateImpRequest : updateImpActivity;

    const stamp = () => {
      const at = new Date(deps.now());

      ignoreRejection(write(deps.db, id, at), 'activity accounting is best effort');
    };

    const wait = use.signal === undefined ? {} : { signal: use.signal };

    const opened = await openGuest<ImpRecord>({
      admit: (imp) => {
        const refusal = checkStoredClaim(imp.claim, use.token, 'run');

        if (refusal !== null) {
          throw new ImpClaimError(refusal);
        }
      },
      mode: use.mode,
      ...wait,
      reserve: () => (countAs === null ? undefined : deps.tracker.reserve(id, countAs, stamp)),
      observe: () => turns.observeTurn(id, use.mode),
      read: async () => {
        const found = await turns.findImp(target);

        const vmId = found.state === 'running' ? found.vmId : null;

        const isRunning =
          vmId === null ? false : await deps.vms.probeVm(buildFirecrackerHandle(vmId));

        await requireTargetCaller(deps, target, found);

        return { imp: found, isRunning };
      },
      stamp,
      takeTurn: (bind) => {
        const started = performance.now();

        return turns.withImp(
          target,
          async (imp) => {
            use.signal?.throwIfAborted();

            if (imp.state !== 'running' && use.mode === 'wait') {
              throw await readNotAwakeError(deps.db, imp);
            }

            if (imp.state === 'running') {
              bind(imp);

              return { imp, wokeMs: null };
            }

            const running = await deps.startImp(imp);

            const wokeMs = Math.round(performance.now() - started);

            await requireTargetCaller(deps, target, running);

            bind(running);

            return { imp: running, wokeMs };
          },
          {
            ...wait,
            startsGuest: true,
            ...(use.token !== undefined && { token: use.token }),
          },
        );
      },
    });

    return { ...opened, dial: dialImpAgent(deps.vms, opened.imp) };
  };
}
