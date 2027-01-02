import invariant from 'tiny-invariant';

// The interrupted daemon can leave its caller parked. A normal reply means we missed the cut.
export async function waitForInterruption(
  interrupted: Promise<void>,
  caller: Promise<unknown>,
): Promise<void> {
  const first = await Promise.race([
    caller.then(() => 'finished'),
    interrupted.then(() => 'interrupted'),
  ]);

  invariant(first === 'interrupted', 'the caller finished before impd reached the interruption');
}
