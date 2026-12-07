import { expect, test } from 'bun:test';
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { waitFor } from '@zgeoff/testing';
import { buildStubTerminalConnection } from '../test-utils/build-stub-terminal-connection';
import { ConsoleView } from './console-view';
import type { TerminalSource } from './terminal-source';

function setupTest() {
  const opens: number[] = [];
  const connection = buildStubTerminalConnection();

  const source: TerminalSource = {
    open: () => {
      opens.push(opens.length);

      return Promise.resolve(connection.connection);
    },
  };

  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });

  return {
    opens,
    renderView: (label: string) => (
      <RouterContextProvider router={router}>
        <ConsoleView source={source} label={label} />
      </RouterContextProvider>
    ),
  };
}

test('it keeps its connection when the label changes', async () => {
  const ctx = setupTest();
  const rendered = render(ctx.renderView('web'));

  await rendered.findByText('console on web');

  await waitFor(() => {
    expect(ctx.opens).toHaveLength(1);
  });

  rendered.rerender(ctx.renderView('shop/web'));

  await rendered.findByText('console on shop/web');

  expect(ctx.opens).toHaveLength(1);
});
