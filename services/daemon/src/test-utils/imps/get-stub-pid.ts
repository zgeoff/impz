import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';

interface StubPids {
  readonly findStartedPid: (vmId: string) => number | null;
}

// The pid that the stand-in VMM gave the VM of an imp's row, which a test reads where it plays the
// host's process table.
export function getStubPid(fake: StubPids, imp: Readonly<Pick<ImpRecord, 'vmId'>>): number {
  invariant(imp.vmId !== null, 'the imp has no VM');

  const pid = fake.findStartedPid(imp.vmId);

  invariant(pid !== null, `no VM ${imp.vmId} was started`);

  return pid;
}
