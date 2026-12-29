import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { createRevocations, isCallerLive } from './revocations';

test('#readSignal gives a live signal for an id that was not revoked', () => {
  const revocations = createRevocations();
  const signal = revocations.readSignal('token-a');

  expect(signal?.aborted).toBeFalse();
});

test('#readSignal gives the same signal each time it is asked for one id', () => {
  const revocations = createRevocations();
  const first = revocations.readSignal('token-a');

  expect(revocations.readSignal('token-a')).toBe(first);
});

test('#readSignal gives no signal for a caller with no id', () => {
  const revocations = createRevocations();

  expect(revocations.readSignal(null)).toBeNull();
});

test('#revoke aborts the signal handed out before it', () => {
  const revocations = createRevocations();
  const before = revocations.readSignal('token-a');

  revocations.revoke('token-a');

  expect(before?.aborted).toBeTrue();
});

test('#revoke aborts every signal asked for after it, as for a socket that authenticated before', () => {
  const revocations = createRevocations();

  revocations.revoke('token-a');

  const after = revocations.readSignal('token-a');

  expect(after?.aborted).toBeTrue();
});

test('#end aborts the open signal and gives the same credential a fresh signal on reconnect', () => {
  const revocations = createRevocations();
  const open = revocations.readSignal('token-a');

  revocations.end('token-a');

  const reconnect = revocations.readSignal('token-a');

  expect({ open: open?.aborted, reconnect: reconnect?.aborted }).toStrictEqual({
    open: true,
    reconnect: false,
  });
});

test('#revoke leaves another id’s signal live', () => {
  const revocations = createRevocations();
  const other = revocations.readSignal('token-b');

  revocations.revoke('token-a');

  invariant(other);

  expect(other.aborted).toBeFalse();
});

test('#isRevoked reports an id that was never revoked as live', () => {
  const revocations = createRevocations();

  expect(revocations.isRevoked('grant-a')).toBeFalse();
});

test('#isRevoked remembers a revoked id for the per-request check', () => {
  const revocations = createRevocations();

  revocations.revoke('grant-a');

  expect(revocations.isRevoked('grant-a')).toBeTrue();
});

test('#isRevoked keeps another id live after a revoke', () => {
  const revocations = createRevocations();

  revocations.revoke('grant-a');

  expect(revocations.isRevoked('grant-b')).toBeFalse();
});

test('#isCallerLive refuses a principal once any ID that ends it is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-a',
    revokedBy: ['grant-a', 'tok-a'],
    kind: 'oauth',
  });

  revocations.revoke('tok-a');

  expect(isCallerLive(revocations, principal)).toBe(false);
});

test('#isCallerLive refuses an OAuth grant once it is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-a',
    revokedBy: ['grant-a'],
    kind: 'oauth',
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, principal)).toBe(false);
});

test('#isCallerLive keeps a sibling OAuth grant live when another grant is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-b',
    revokedBy: ['grant-b'],
    kind: 'oauth',
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, principal)).toBe(true);
});

test('#isCallerLive keeps a principal that no ID ends live', () => {
  const revocations = createRevocations();
  const principal = buildMockPrincipal({ kind: 'dashboard' });

  expect(isCallerLive(revocations, principal)).toBe(true);
});
