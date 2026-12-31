import type { ServicesList } from '@impz/agent-protocol';
import type { ServiceDef } from '@impz/api';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import { checkNotRoot, checkServiceAuthority } from './check-service-authority';
import { createServiceReads } from './create-service-reads';
import type { ServiceReadDeps, ServiceReads } from './create-service-reads';
import type { AddressSend, AddressWork, ServiceAddresses, ServiceAsk, ServiceCalls } from './types';

// Whether the caller may manage the imp now. A refusal when it may no longer do what it asked.
type ProbeManage = () => Promise<boolean | Refused>;

interface AddRequest {
  readonly probeManage: ProbeManage;
  readonly replace: boolean;

  // the port that an address of the service's own leads to; left out, the service keeps the one it
  // has
  readonly port: number | undefined;
}

interface ServiceApi extends ServiceReads {
  readonly addService: (
    from: ServiceAsk,
    def: Readonly<ServiceDef>,
    request: AddRequest,
  ) => Promise<Refused | null>;
  readonly removeService: (
    from: ServiceAsk,
    service: string,
    probeManage: ProbeManage,
  ) => Promise<Refused | null>;
  readonly restartService: (
    from: ServiceAsk,
    service: string,
    probeManage: ProbeManage,
  ) => Promise<Refused | null>;
}

interface ServiceApiDeps extends ServiceReadDeps {
  readonly addresses: ServiceAddresses;
}

interface RightsCheck {
  readonly service: string;
  readonly probeManage: ProbeManage;

  // decides for a caller without manage, on what the guest runs
  readonly check: (listed: ServicesList) => Refused | null;
}

export function createServiceApi(deps: ServiceApiDeps): ServiceApi {
  const guest = deps.guest;

  const withGuest = async <T>(
    from: ServiceAsk,
    work: (opened: OpenGuest) => Promise<T | Refused>,
  ): Promise<T | Refused> => {
    const opened = await deps.openGuest(from.caller, from.ask, { countAs: 'exec', mode: 'wake' });

    if (isRefused(opened)) {
      return opened;
    }

    try {
      return await work(opened);
    } finally {
      opened.end();
    }
  };

  const withRights = (
    from: ServiceAsk,
    rights: RightsCheck,
    work: (opened: OpenGuest, nonRoot: boolean) => Promise<Refused | null>,
  ): Promise<Refused | null> =>
    withGuest(from, async (opened) => {
      const manages = await rights.probeManage();

      if (isRefused(manages)) {
        return manages;
      }

      if (!manages) {
        const listed = await guest.listForChange(opened, rights.service);

        const denied = isRefused(listed) ? listed : rights.check(listed);

        if (denied !== null) {
          return denied;
        }
      }

      return work(opened, !manages);
    });

  const makeGuestReader =
    (from: ServiceAsk): AddressWork['readGuest'] =>
    (row) =>
      withGuest(from, async (opened) => {
        const service = await guest.readAttempt(opened, row.service, row.attempt);

        return { service, vmID: opened.vmID };
      });

  return {
    ...createServiceReads(deps),
    addService: (from, def, request) => {
      const rights = {
        service: def.name,
        probeManage: request.probeManage,
        check: (listed: ServicesList) => checkServiceAuthority(listed, def, request.replace),
      };

      return deps.addresses.runAdd(from, def.name, request.port, {
        send: (options) =>
          withRights(from, rights, (opened, nonRoot) =>
            sendChange({ guest, opened, service: def.name, nonRoot, options }, (guard) =>
              guest.add(opened, def, request.replace, guard),
            ),
          ),
        readGuest: makeGuestReader(from),
      });
    },
    removeService: (from, service, probeManage) => {
      const rights = {
        service,
        probeManage,
        check: (listed: ServicesList) => checkNotRoot(listed, service, 'remove'),
      };

      return deps.addresses.runRemove(from, service, {
        send: (options) =>
          withRights(from, rights, (opened, nonRoot) =>
            sendChange({ guest, opened, service, nonRoot, options }, (guard) =>
              guest.remove(opened, service, guard),
            ),
          ),
        readGuest: makeGuestReader(from),
      });
    },
    restartService: (from, service, probeManage) =>
      withRights(
        from,
        { service, probeManage, check: (listed) => checkNotRoot(listed, service, 'restart') },
        (opened, nonRoot) => guest.restart(opened, service, nonRoot),
      ),
  };
}

interface ServiceChange {
  readonly guest: Pick<ServiceCalls, 'prepare'>;
  readonly opened: OpenGuest;
  readonly service: string;
  readonly nonRoot: boolean;
  readonly options: AddressSend;
}

async function sendChange(
  change: ServiceChange,
  send: (guard: Parameters<ServiceCalls['remove']>[2]) => Promise<Refused | null>,
): Promise<Refused | null> {
  const opened = change.opened;
  const attempt = change.options.attempt;
  const nonRoot = change.nonRoot;

  const unprepared =
    attempt === undefined ? null : await change.guest.prepare(opened, change.service, attempt);

  if (unprepared !== null) {
    return unprepared;
  }

  const refused = await change.options.beforeSend(opened.vmID);

  const guard = attempt !== undefined || nonRoot ? { attempt, nonRoot } : undefined;

  return refused ?? send(guard);
}
