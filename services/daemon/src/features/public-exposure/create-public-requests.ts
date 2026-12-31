import { buildRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { FoundLabel, ProxyRoute } from '../../services/wake-proxy/types';
import type { ExposureStore } from './create-exposure-store';
import { isCredential } from './is-credential';
import { createPublicLimits } from './public-limits';
import type { Exposure, PublicExposureDeps } from './types';

// the same for no imp and for one that isn't public, so a stranger can't tell them apart
const HINT = 'No public imp here.';
const NOT_HERE = { kind: 'none', hint: HINT } as const;

// The code gives the visitor the page for no such imp. The words never leave impd.
const NOT_PUBLIC = buildRefused('NOT_FOUND', 'The imp is not on the internet under this exposure.');

interface PublicRequestsDeps extends Pick<PublicExposureDeps, 'findKnownLabel' | 'nowMs'> {
  readonly readImp: PublicExposureDeps['imps']['readImp'];
  readonly readExposure: ExposureStore['readExposure'];
}

interface PublicImp {
  readonly found: FoundLabel;
  readonly id: ImpID;
  readonly isAwake: boolean;
  readonly exposure: Exposure;
}

// Decides what each request from the internet gets, and ends those that are open when the exposure
// they came in under changes.
export function createPublicRequests(deps: PublicRequestsDeps) {
  const limits = createPublicLimits(deps.nowMs);

  // the open requests of each imp
  const visits = new Map<string, Set<AbortController>>();

  const openVisit = (id: string) => {
    const visit = new AbortController();

    const open = visits.get(id) ?? new Set();

    visits.set(id, open.add(visit));

    return {
      signal: visit.signal,
      end: (): void => {
        open.delete(visit);

        if (open.size === 0 && visits.get(id) === open) {
          visits.delete(id);
        }
      },
    };
  };

  const findOwnLabel = (label: string | null): FoundLabel | null => {
    const found = label === null ? null : deps.findKnownLabel(label);

    return found === null || found.service !== null ? null : found;
  };

  const readPublicImp = async (found: FoundLabel): Promise<PublicImp | null> => {
    const imp = await deps.readImp(found.id);

    const exposure = imp === null ? null : await deps.readExposure(imp.id);

    return imp === null || exposure === null
      ? null
      : { found, id: imp.id, isAwake: imp.state === 'running', exposure };
  };

  // A stranger wakes no imp that asks for a credential, so the order stays: public, credential,
  // open requests, wakes.
  const resolveRoute = (
    target: PublicImp,
    authorization: string | null,
    visit: ReturnType<typeof openVisit>,
  ): ProxyRoute => {
    const id = target.id;
    const exposure = target.exposure;
    const scheme = exposure.auth === 'token' ? 'Bearer' : 'Basic';
    const challenge = `${scheme} realm="${target.found.label}", charset="UTF-8"`;

    // No credential at all is a browser before its password prompt: it always gets the challenge,
    // and counts against no limit, so a stranger cannot block the prompt.
    if (exposure.auth !== 'none' && authorization === null) {
      return { kind: 'unauthorized', challenge };
    }

    if (!isCredential(exposure, authorization)) {
      return limits.tryFail(id)
        ? { kind: 'unauthorized', challenge }
        : {
            kind: 'limited',
            detail: 'Too many failed sign-ins; try again later.',
            retryAfterS: limits.readRetryS('failure'),
          };
    }

    const releaseSlot = limits.tryOpen(id);

    if (releaseSlot === null) {
      return { kind: 'limited', detail: 'Too many open requests to this site.', retryAfterS: 1 };
    }

    if (!target.isAwake && !limits.tryWake(id)) {
      releaseSlot();

      return {
        kind: 'limited',
        detail: 'This site woke too often; try again later.',
        retryAfterS: limits.readRetryS('wake'),
      };
    }

    return {
      ...target.found,
      kind: 'imp',

      // the imp may have left the address the visitor asked for, too
      by: async (trx, imp) => {
        const current = await deps.readExposure(id, trx);

        return target.found.isStill(imp) && isSameExposure(current, exposure) ? null : NOT_PUBLIC;
      },
      visitor: 'public',
      dropsAuthorization: exposure.auth !== 'none',
      keepsForwardedHost: false,
      until: visit.signal,
      release: () => {
        releaseSlot();

        visit.end();
      },
    };
  };

  return {
    routing: {
      hint: HINT,

      // what the operator publishes
      redirectPort: 443,
      mayRedirect: async (label: string | null): Promise<boolean> => {
        const found = findOwnLabel(label);

        return found !== null && (await readPublicImp(found)) !== null;
      },
      readRoute: async (label: string | null, request: Request): Promise<ProxyRoute> => {
        const found = findOwnLabel(label);

        if (found === null) {
          return NOT_HERE;
        }

        // Before the read, so a change that commits after it ends this request too.
        const visit = openVisit(found.id);
        let isOpen = false;

        try {
          const target = await readPublicImp(found);

          const route =
            target === null
              ? NOT_HERE
              : resolveRoute(target, request.headers.get('authorization'), visit);

          isOpen = route.kind === 'imp';

          return route;
        } finally {
          if (!isOpen) {
            visit.end();
          }
        }
      },
    },

    // ends the requests that came in under the exposure the imp had
    endRequests: (id: ImpID): void => {
      const open = visits.get(id);

      visits.delete(id);

      for (const visit of open ?? []) {
        visit.abort();
      }
    },
  };
}

function isSameExposure(current: Exposure | null, seen: Exposure): boolean {
  return (
    current !== null &&
    current.auth === seen.auth &&
    current.user === seen.user &&
    current.hash === seen.hash
  );
}
