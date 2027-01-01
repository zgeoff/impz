import { expect, mock, test } from 'bun:test';
import {
  buildStubDialStream,
  buildStubGuestListener,
  guestChannels,
} from '@impz/testing/test-utils/guest-channels';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Caller } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createTunnelAccess } from './create-tunnel-access';
import type { TunnelDeps } from './types';

function setupTest() {
  const id = toTagged<ImpID>('imp-reed');
  const vm = { id: 'vm-1' };
  const endUse = mock();
  const accept = mock(() => Promise.resolve(buildStubDialStream().stream));

  const openGuest = mock<TunnelDeps['openGuest']>(() =>
    Promise.resolve({
      id,
      vmID: vm.id,
      dial: { connect: () => Promise.reject(new Error('unexpected connection')) },
      wokeMs: null,
      end: endUse,
    }),
  );

  const openTunnel = createTunnelAccess({
    readImp: () => Promise.resolve({ id, name: 'reed', project: null }),
    checkStoredImp: () => Promise.resolve(null),
    access: {
      checkImp: () => () => Promise.resolve(buildRefused('FORBIDDEN', 'no rights')),
      recordCall: () => {},
    },
    openGuest,
    guest: {
      dial: () => Promise.reject(new Error('unexpected dial')),
      listen: () =>
        Promise.resolve(buildStubGuestListener('fwd1', { network: 'tcp', port: 6080 }).listener),
      accept,
    },
    channels: guestChannels,
    nowMs: () => 0,
  });

  const signal = new AbortController().signal;

  const principal: Caller['principal'] = {
    kind: 'token',
    id: { iss: 'impz', sub: 'agent' },
    credentialId: 'agent',
    display: 'agent',
    leaseDisplay: 'agent',
    canOwn: true,
    grants: [],
    grantable: [],
    imageRefPrefix: null,
    revokedBy: ['agent'],
    expiresAt: null,
    impId: null,
  };

  return {
    id,
    vm,
    endUse,
    accept,
    openGuest,
    backend: openTunnel({ principal, ended: signal }, signal),
  };
}

test('it takes a client in the VM that listens, by the ID that the guest gave its listener', async () => {
  const ctx = setupTest();

  const listener = await ctx.backend.openListener(ctx.id, { network: 'tcp', port: 6080 }, 'reed');

  invariant(!isRefused(listener));

  const stream = await ctx.backend.openAccept(ctx.id, listener.id, 3, 'reed');

  expect(isRefused(stream)).toBeFalse();

  expect(ctx.accept).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ vmID: 'vm-1' }),
    'fwd1',
    3,
  );
});

test('it refuses a client in another VM while the lost listener is not closed yet', async () => {
  const ctx = setupTest();

  const listener = await ctx.backend.openListener(ctx.id, { network: 'tcp', port: 6080 }, 'reed');

  invariant(!isRefused(listener));

  ctx.vm.id = 'vm-2';

  ctx.endUse.mockClear();

  const refused = await ctx.backend.openAccept(ctx.id, listener.id, 1, 'reed');

  expect(refused).toStrictEqual(
    buildRefused('NOT_FOUND', 'the listener is gone from this guest; listen again'),
  );

  expect(ctx.accept).not.toHaveBeenCalled();
  expect(ctx.endUse).toHaveBeenCalledOnce();
});

test('it counts a use for a client, and none for a listener', async () => {
  const ctx = setupTest();

  const listener = await ctx.backend.openListener(ctx.id, { network: 'tcp', port: 6080 }, 'reed');

  invariant(!isRefused(listener));

  await ctx.backend.openAccept(ctx.id, listener.id, 1, 'reed');

  expect(ctx.openGuest.mock.calls.map((call) => call[2])).toStrictEqual([
    { countAs: null, mode: 'wake' },
    { countAs: 'tunnel', mode: 'wait' },
  ]);
});
