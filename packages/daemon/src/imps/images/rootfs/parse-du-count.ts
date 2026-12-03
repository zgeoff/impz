export function parseDuCount(stdout: string): number {
  const count = Number(stdout.split(/\s/u)[0]);

  if (!Number.isSafeInteger(count)) {
    throw new TypeError(`du printed ${stdout}`);
  }

  return count;
}
