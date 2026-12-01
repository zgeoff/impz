export class VmSurvivedError extends Error {
  constructor(pid: number) {
    super(`firecracker ${String(pid)} survived SIGKILL`);

    this.name = 'VmSurvivedError';
  }
}
