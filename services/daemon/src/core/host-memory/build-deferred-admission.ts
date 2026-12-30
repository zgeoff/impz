import invariant from 'tiny-invariant';
import type { MemoryAdmission } from '../../vm/imps-contract/memory-admission';
import type { RamGovernor } from './ram-governor';

type AdmittingGovernor = MemoryAdmission &
  Pick<
    RamGovernor,
    | 'admit'
    | 'release'
    | 'commitPool'
    | 'beginPoolReading'
    | 'isPoolStale'
    | 'admitGrow'
    | 'raiseGrow'
    | 'keepGrow'
    | 'releaseGrow'
  >;

export interface DeferredAdmission {
  readonly admission: MemoryAdmission;
  readonly raiseGrow: RamGovernor['raiseGrow'];
  readonly admitGrow: RamGovernor['admitGrow'];
  readonly keepGrow: RamGovernor['keepGrow'];
  readonly releaseGrow: RamGovernor['releaseGrow'];
  readonly beginPoolReading: RamGovernor['beginPoolReading'];
  readonly isPoolStale: RamGovernor['isPoolStale'];
  readonly attach: (governor: AdmittingGovernor) => void;
}

// The governor reads the imp service it admits boots for, so the service takes this
// admission first and the governor attaches once both exist.
export function buildDeferredAdmission(): DeferredAdmission {
  const holder: { governor: AdmittingGovernor | null } = { governor: null };

  const requireGovernor = (): AdmittingGovernor => {
    invariant(holder.governor, 'RAM admission ran before the RAM governor was attached');

    return holder.governor;
  };

  return {
    admission: {
      admit: (request) => requireGovernor().admit(request),
      release: (id) => {
        requireGovernor().release(id);
      },
      listChargedVMs: (impID) => requireGovernor().listChargedVMs(impID),
      commitPool: (request) => requireGovernor().commitPool(request),
      hasGrant: (vmID) => requireGovernor().hasGrant(vmID),
      observeLaunch: (vmID) => {
        requireGovernor().observeLaunch(vmID);
      },
      cancelStart: (vmID) => requireGovernor().cancelStart(vmID),
      observeAdoption: (previousVMID, vmID) => {
        requireGovernor().observeAdoption(previousVMID, vmID);
      },
      observeSurvivor: (...args) => {
        requireGovernor().observeSurvivor(...args);
      },
      stop: (reason) => {
        requireGovernor().stop(reason);
      },
    },
    raiseGrow: (vmID) => requireGovernor().raiseGrow(vmID),
    admitGrow: (request) => requireGovernor().admitGrow(request),
    keepGrow: (id) => {
      requireGovernor().keepGrow(id);
    },
    releaseGrow: (id) => {
      requireGovernor().releaseGrow(id);
    },
    beginPoolReading: (vmID) => requireGovernor().beginPoolReading(vmID),
    isPoolStale: (id, reading) => requireGovernor().isPoolStale(id, reading),
    attach: (governor) => {
      holder.governor = governor;
    },
  };
}
