import { OperationStepError } from '@impz/durable';

// cgroup.kill stops every process a guest escape forks, faster than any /proc scan, so a jailed VM
// never starts without its cgroup.
export class NoJailCgroupError extends OperationStepError {
  constructor() {
    super(
      'boot_refused',
      'a jailed VM starts only in its own cgroup, and it has none: the cpu controller is not delegated to /sys/fs/cgroup/imps, or the setup of imps/<id> failed (see the log); set IMP_JAILER=false on a host without cgroup delegation',
    );

    this.name = 'NoJailCgroupError';
  }
}
