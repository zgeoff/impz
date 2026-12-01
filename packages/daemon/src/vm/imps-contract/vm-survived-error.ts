export class VmSurvivedError extends Error {
  constructor(pid: number, reason = `firecracker ${String(pid)} survived SIGKILL`) {
    super(reason);

    this.name = 'VmSurvivedError';
  }
}
