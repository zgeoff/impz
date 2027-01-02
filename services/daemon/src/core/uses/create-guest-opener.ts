import { ignoreRejection } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { checkStoredClaim } from '../claims/check-stored-claim';
import type { AgentDial, VmDriver } from '../drivers/vm/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import { updateImpActivity, updateImpRequest } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { HeldRecord } from '../turns/types';
import type { CallAsk, CheckAsk } from '../write-imp/ask';
import { checkAskAllowed } from '../write-imp/check-ask-allowed';
import type { ClaimToken } from '../write-imp/claim';
import type { StoredImp } from '../write-imp/stored-imp';
import { toStoredImp } from '../write-imp/to-stored-imp';
import type { UseTracker } from './create-use-tracker';
import { dialImpAgent } from './dial-imp-agent';
import { openGuest } from './open-guest';
import { readNotAwakeRefusal } from './read-not-awake-refusal';
import type { UseRequest } from './types';

interface GuestOpenerDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly checkAsk: CheckAsk;
  readonly tracker: Pick<UseTracker, 'reserve'>;
  readonly turns: Pick<
    ImpTurns,
    'checkAdmission' | 'findImp' | 'observeTurn' | 'requireOutsideTransaction' | 'withImp'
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
) => Promise<OpenedGuest | Refused>;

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
      // impd may have begun to stop while the imp was read
      admit: (imp) => turns.checkAdmission() ?? checkStoredClaim(imp.claim, use.token, 'run'),
      mode: use.mode,
      ...wait,
      reserve: () => (countAs === null ? undefined : deps.tracker.reserve(id, countAs, stamp)),
      observe: () => turns.observeTurn(id, use.mode),
      read: async () => {
        const found = await turns.findImp(ask);

        if (isRefused(found)) {
          return found;
        }

        const vmId = found.state === 'running' ? found.vmId : null;

        const isRunning =
          vmId === null ? false : await deps.vms.probeVm(buildFirecrackerHandle(vmId));

        const denied = await checkAskAllowed(deps, ask, found);

        return denied ?? { imp: found, isRunning };
      },
      stamp,
      takeTurn: (bind) => {
        const started = performance.now();

        return turns.withImp(
          ask,
          async (imp) => {
            use.signal?.throwIfAborted();

            if (imp.state !== 'running' && use.mode === 'wait') {
              return readNotAwakeRefusal(deps.db, imp);
            }

            if (imp.state === 'running') {
              bind(imp);

              return { imp, wokeMs: null };
            }

            const running = await deps.startImp(imp);

            const wokeMs = Math.round(performance.now() - started);

            const denied = await checkAskAllowed(deps, ask, running);

            if (denied !== null) {
              return denied;
            }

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

    return isRefused(opened)
      ? opened
      : { ...opened, imp: toStoredImp(opened.imp), dial: dialImpAgent(deps.vms, opened.imp) };
  };
}
