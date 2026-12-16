import type { Clock } from '@zgeoff/std';
import type { ReactNode } from 'react';
import { createContext, use } from 'react';

const ClockContext = createContext<Clock | null>(null);

interface ClockProviderProps {
  readonly clock: Clock;
  readonly children: ReactNode;
}

export function ClockProvider(props: ClockProviderProps) {
  return <ClockContext value={props.clock}>{props.children}</ClockContext>;
}

export function useClock(): Clock {
  const clock = use(ClockContext);

  if (clock === null) {
    throw new Error('useClock needs a ClockProvider');
  }

  return clock;
}
