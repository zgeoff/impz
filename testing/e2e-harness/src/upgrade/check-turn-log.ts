export function checkTurnLog(log: string): void {
  const start = log.lastIndexOf('impd.api api on :');

  if (start === -1) {
    throw new Error('The log does not cover impd startup');
  }

  if (!log.includes('impd.stop every imp asleep in ', start)) {
    throw new Error('The log does not cover impd shutdown');
  }

  const warning = log.split('\n').find((line) => line.includes('nested wait for imp '));

  if (warning !== undefined) {
    throw new Error(warning);
  }
}

if (import.meta.main) {
  const log = await Bun.stdin.text();

  checkTurnLog(log);
}
