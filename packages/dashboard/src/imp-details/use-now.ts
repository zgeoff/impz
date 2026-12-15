import { useEffect, useState } from 'react';
import { useClock } from '../clock/clock-provider';

export function useNow(intervalMs = 5000): number {
  const clock = useClock();
  const [now, setNow] = useState(() => clock.now());

  useEffect(() => {
    let cancel = (): void => {};

    const refresh = (): void => {
      setNow(clock.now());

      cancel = clock.schedule(refresh, intervalMs);
    };

    cancel = clock.schedule(refresh, intervalMs);

    return () => {
      cancel();
    };
  }, [clock, intervalMs]);

  return now;
}
