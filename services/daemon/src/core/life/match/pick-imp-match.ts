import type { ImpRecord } from '../../../platform/db/list-imps';
import type { FoundVM, OperationVMs } from './types';

// With `settle`, the row and the host agree, but for the memory that a sleeping imp holds.
export type ImpMatch =
  | { readonly kind: 'settle' }

  // an open operation still owns the VM, and its undo decides
  | { readonly kind: 'leave' }

  // the VM may hold the disk and can't be stopped, so the row names it in `error`
  | { readonly kind: 'hold'; readonly error: string }

  // the imp's own guest is paused, and may run once it has its RAM
  | { readonly kind: 'resume' }

  // the guest that a cut wake left goes on
  | { readonly kind: 'adopt' }

  // the VM is no guest of the imp's: it goes, and the imp keeps what it has
  | { readonly kind: 'stop'; readonly error: string }

  // the VM goes, and the memory that the imp sleeps on with it, so its next start is a cold boot
  | { readonly kind: 'discard'; readonly error: string };

// Decides what to do with an imp and the VM that the host has for it after a restart.
export function pickImpMatch(
  imp: Readonly<Pick<ImpRecord, 'state' | 'vmId'>>,
  vm: FoundVM | undefined,
  work: OperationVMs,
): ImpMatch {
  if (vm === undefined) {
    return { kind: 'settle' };
  }

  const mayRunVM = imp.state !== 'sleeping' && imp.state !== 'stopped';

  if (mayRunVM && imp.vmId === vm.handle.vmId) {
    return imp.state === 'running' ? pickGuestMatch(vm, work) : { kind: 'settle' };
  }

  if (work.held.has(vm.handle.vmId)) {
    return imp.state === 'sleeping' && work.wakes.has(vm.handle.vmId)
      ? { kind: 'hold', error: 'could not stop a VM a wake left' }
      : { kind: 'leave' };
  }

  return imp.state === 'sleeping'
    ? pickSleeperMatch(vm, work)
    : { kind: 'stop', error: 'impd could not stop a VM that no record owns' };
}

const SHARED_SOCKET = "impd could not stop the VMs that share this imp's socket";

// the VM that the row of a running imp names
function pickGuestMatch(vm: FoundVM, work: OperationVMs): ImpMatch {
  if (work.sleeps.has(vm.handle.vmId)) {
    return { kind: 'hold', error: 'could not stop a VM a sleep left' };
  }

  // a capture that is still open left what it copied, and its VM is fine once it runs again
  if (vm.phase !== 'running' && work.captures.has(vm.handle.vmId)) {
    return { kind: 'hold', error: 'could not stop a VM a memory capture left' };
  }

  // a second VM on the socket answers for the guest too, so the phase says nothing of the guest's
  if (vm.hasLiveStrays) {
    return { kind: 'hold', error: SHARED_SOCKET };
  }

  return vm.phase === 'paused' ? { kind: 'resume' } : { kind: 'settle' };
}

// a VM beside an imp that sleeps, which no open operation owns
function pickSleeperMatch(vm: FoundVM, work: OperationVMs): ImpMatch {
  // two VMs on one socket: neither is the imp's guest to trust
  if (vm.hasStrays) {
    return { kind: 'discard', error: SHARED_SOCKET };
  }

  // a boot that ended before its row was written holds none of the imp's memory
  if (work.booted.has(vm.handle.vmId)) {
    return { kind: 'discard', error: 'could not stop a VM that a cold boot left' };
  }

  return vm.phase === 'launched'
    ? { kind: 'stop', error: 'impd could not stop a VM that no record owns' }
    : { kind: 'adopt' };
}
