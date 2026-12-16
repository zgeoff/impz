export function probeSquashfsTools(): boolean {
  // the PATH as it is now: Bun.which reads the one the process started with
  const options = { PATH: process.env['PATH'] ?? '' };

  return Bun.which('mksquashfs', options) !== null && Bun.which('unsquashfs', options) !== null;
}
