import { expect, test } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { createFakeClock } from '@zgeoff/testing/clock';
import type { ReactNode } from 'react';
import { ClockProvider } from '../clock/clock-provider';
import { useNow } from './use-now';

interface WrapperProps {
  readonly children: ReactNode;
}

function setupTest() {
  const clock = createFakeClock({ startMs: 1_700_000_000_000 });

  const wrapper = (props: WrapperProps) => (
    <ClockProvider clock={clock}>{props.children}</ClockProvider>
  );

  return { clock, wrapper };
}

test('#useNow returns the time of the clock it runs under', () => {
  const ctx = setupTest();
  const rendered = renderHook(() => useNow(), { wrapper: ctx.wrapper });

  expect(rendered.result.current).toBe(1_700_000_000_000);
});

test('#useNow returns the new time each time the clock moves one interval', () => {
  const ctx = setupTest();
  const rendered = renderHook(() => useNow(1000), { wrapper: ctx.wrapper });

  act(() => {
    ctx.clock.advance(1000);
  });

  expect(rendered.result.current).toBe(1_700_000_001_000);

  act(() => {
    ctx.clock.advance(1000);
  });

  expect(rendered.result.current).toBe(1_700_000_002_000);
});

test('#useNow keeps the time it has until the clock moves a whole interval', () => {
  const ctx = setupTest();
  const rendered = renderHook(() => useNow(1000), { wrapper: ctx.wrapper });

  act(() => {
    ctx.clock.advance(999);
  });

  expect(rendered.result.current).toBe(1_700_000_000_000);
});

test('#useNow cancels its refresh when it unmounts', () => {
  const ctx = setupTest();
  const rendered = renderHook(() => useNow(1000), { wrapper: ctx.wrapper });

  rendered.unmount();

  expect(ctx.clock.countPending()).toBe(0);
});
