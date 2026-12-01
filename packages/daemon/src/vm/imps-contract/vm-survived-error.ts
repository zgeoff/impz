export class VmSurvivedError extends Error {
  readonly pid: number;

  // the group a wake started, whose record names it; null when the caller holds no group
  readonly vmId: string | null;

  constructor(
    pid: number,
    reason = `firecracker ${String(pid)} survived SIGKILL`,
    vmId: string | null = null,
  ) {
    super(reason);

    this.name = 'VmSurvivedError';
    this.pid = pid;
    this.vmId = vmId;
  }
}
