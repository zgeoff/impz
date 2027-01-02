import { ignoreRejection } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { checkStoredClaim } from '../claims/check-stored-claim';
import { ImpClaimError } from '../claims/imp-claim-error';
import type { AgentDial, VmDriver } from '../drivers/vm/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import { updateImpActivity, updateImpRequest } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { HeldRecord } from '../turns/types';
import type { CallAsk, RequireCheck } from '../write-imp/ask';
import type { ClaimToken } from '../write-imp/claim';
import { requireAskAllowed } from '../write-imp/require-ask-allowed';
import type { StoredImp } from '../write-imp/stored-imp';
import { toStoredImp } from '../write-imp/to-stored-imp';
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
  readonly imp: StoredImp;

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
  ask: Readonly<CallAsk>,
  use: Readonly<GuestUse>,
) => Promise<OpenedGuest>;

export function createGuestOpener(deps: Readonly<GuestOpenerDeps>): OpenImpGuest {
  const turns = deps.turns;

  return async (ask, use) => {
    turns.requireOutsideTransaction();

    const id = ask.id;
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
        const found = await turns.findImp(ask);

        const vmId = found.state === 'running' ? found.vmId : null;

        const isRunning =
          vmId === null ? false : await deps.vms.probeVm(buildFirecrackerHandle(vmId));

        await requireAskAllowed(deps, ask, found);

        return { imp: found, isRunning };
      },
      stamp,
      takeTurn: (bind) => {
        const started = performance.now();

        return turns.withImp(
          ask,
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

            await requireAskAllowed(deps, ask, running);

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

    return {
      ...opened,
      imp: toStoredImp(opened.imp),
      dial: dialImpAgent(deps.vms, opened.imp),
    };
  };
}
