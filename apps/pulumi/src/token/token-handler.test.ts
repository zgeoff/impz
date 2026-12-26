import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing';
import * as z from 'zod';
import { buildSSHKey } from '../test-utils/build-ssh-key';
import { buildUrn } from '../test-utils/build-urn';
import { findOut } from '../test-utils/find-out';
import { SSH_KEY_FIXTURES } from '../test-utils/ssh-key-fixtures';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN, buildSecretValue } from '../values';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });

  return started;
}

test('it creates the token that the program declares, and keeps its secret as a Pulumi secret', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
  });

  const tokens = await ctx.impd.client.tokens.list();

  const held = tokens.find((token) => token.name === 'dispatcher');

  expect(created.id).toBe('dispatcher');

  expect(created.outs).toStrictEqual({
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    secret: buildSecretValue(expect.any(String)),
    sshKeyFingerprints: [],
  });

  expect(held).toMatchObject({ scope: 'manage', imps: ['disp-*'] });
});

test('it creates a token with its SSH keys and reports impd fingerprints', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  });

  expect(findOut(created.outs, 'sshKeyFingerprints')).toStrictEqual([
    SSH_KEY_FIXTURES.relay.fingerprint,
  ]);
});

test('it creates a token that may grant the secrets of its refs', async () => {
  const ctx = await setupTest();

  const added = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-relay-value',
    preset: 'github',
  });

  await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: added.generation }],
  });

  const tokens = await ctx.impd.client.tokens.list();

  expect(tokens.find((token) => token.name === 'dispatcher')?.grantable).toStrictEqual([
    'relay-key',
  ]);
});

test('it fails a create that impd refuses with impd code and message', async () => {
  const ctx = await setupTest();

  const first = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  expect(first.id).toBe('dispatcher');

  await expect(
    ctx.provider.create(buildUrn('Token', 'dispatcher'), { name: 'dispatcher', scope: 'read' }),
  ).rejects.toThrow('tokens.create with CONFLICT');
});

test('it reads a token that pulumi import adopts, with no secret and no SSH keys', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.tokens.create({
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), {});

  expect(read.props).toStrictEqual({
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    sshKeyFingerprints: [SSH_KEY_FIXTURES.relay.fingerprint],
  });
});

test('it reads the secret from state again on a refresh', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  expect(findOut(read.props, 'secret')).toStrictEqual(findOut(created.outs, 'secret'));
});

test('it reports a token that was deleted outside pulumi as gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  await ctx.impd.client.tokens.remove({ name: 'dispatcher' });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  expect(read.id).toBe('');
});

test('it reads a grantable list that someone changed outside pulumi', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.secrets.add({ name: 'relay-key', value: 'dummy-one', preset: 'github' });

  const build = await ctx.impd.client.secrets.add({
    name: 'build-key',
    value: 'dummy-two',
    preset: 'npm',
  });

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: ['relay-key'],
  });

  await ctx.impd.client.tokens.update({
    name: 'dispatcher',
    grantable: ['relay-key', 'build-key'],
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  expect(findOut(read.props, 'grantable')).toStrictEqual([
    'relay-key',
    { name: 'build-key', generation: build.generation },
  ]);
});

test('it reads a grantable entry whose secret was rebound as a change that the diff finds', async () => {
  const ctx = await setupTest();

  const added = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  const inputs = {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: added.generation }],
  };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), inputs);

  await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'anthropic',
    replace: true,
    rebind: true,
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  const diff = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    read.props,
    inputs,
  );

  expect(diff.changes).toBe(true);
});

test('it diffs a token that matches its state as unchanged', async () => {
  const ctx = await setupTest();

  const inputs = {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), inputs);

  const diff = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    inputs,
  );

  expect(diff).toStrictEqual({ changes: false, replaces: [], deleteBeforeReplace: true });
});

test('it replaces a token whose scope changes', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  const diff = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      name: 'dispatcher',
      scope: 'exec',
    },
  );

  expect(diff).toStrictEqual({ changes: true, replaces: ['scope'], deleteBeforeReplace: true });
});

test('it replaces a token whose imps change, and compares imps as a set', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
    imps: ['disp-*', 'run-*'],
  });

  const reordered = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      name: 'dispatcher',
      scope: 'read',
      imps: ['run-*', 'disp-*'],
    },
  );

  const changed = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      name: 'dispatcher',
      scope: 'read',
      imps: ['run-*'],
    },
  );

  expect(reordered.changes).toBe(false);
  expect(changed.replaces).toStrictEqual(['imps']);
});

test('it reports an update for an input that is unknown in a preview', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  const diff = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      name: 'dispatcher',
      scope: 'read',
      imageRefPrefix: UNKNOWN,
    },
  );

  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
});

test('it passes an unknown input through check unchanged', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Token', 'dispatcher'),
    {},
    { name: UNKNOWN, scope: 'read' },
  );

  expect(checked).toStrictEqual({ inputs: { name: UNKNOWN, scope: 'read' }, failures: [] });
});

test('it fails check on an input that impd would refuse', async () => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Token', 'dispatcher'),
    {},
    { name: 'dispatcher', scope: 'root' },
  );

  expect(checked.failures?.map((failure) => failure.property)).toStrictEqual(['scope']);
});

test('it sends the generations of the refs with a changed grantable list', async () => {
  const ctx = await setupTest();

  const first = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  const inputs = { name: 'dispatcher', scope: 'manage', imps: ['disp-*'] };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), inputs);

  await ctx.provider.update('dispatcher', buildUrn('Token', 'dispatcher'), created.outs, {
    ...inputs,
    grantable: [{ name: 'relay-key', generation: first.generation }],
  });

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'tokens/update');

  expect(call?.input).toStrictEqual({
    name: 'dispatcher',
    grantable: ['relay-key'],
    generations: { 'relay-key': first.generation },
  });
});

test('it clears a stale grantable entry by sending the list again', async () => {
  const ctx = await setupTest();

  const first = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  const inputs = {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: first.generation }],
  };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), inputs);

  const rebound = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'anthropic',
    replace: true,
    rebind: true,
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  await ctx.provider.update('dispatcher', buildUrn('Token', 'dispatcher'), read.props, {
    ...inputs,
    grantable: [{ name: 'relay-key', generation: rebound.generation }],
  });

  const tokens = await ctx.impd.client.tokens.list();

  expect(tokens.find((token) => token.name === 'dispatcher')?.staleGrantable).toStrictEqual([]);
});

test('it adds and removes only the SSH keys whose fingerprints differ', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'dispatcher', scope: 'read' };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    ...inputs,
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  });

  const updated = await ctx.provider.update(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      ...inputs,
      sshKeys: [SSH_KEY_FIXTURES.ci.key],
    },
  );

  const tokens = await ctx.impd.client.tokens.list();

  const held = tokens.find((token) => token.name === 'dispatcher');

  expect(held?.sshKeys.map((key) => key.fingerprint)).toStrictEqual([
    SSH_KEY_FIXTURES.ci.fingerprint,
  ]);

  expect(findOut(updated.outs, 'sshKeyFingerprints')).toStrictEqual([
    SSH_KEY_FIXTURES.ci.fingerprint,
  ]);
});

test('it compares the SSH keys of an imported token with those of the program by fingerprint', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.tokens.create({
    name: 'dispatcher',
    scope: 'read',
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), {});

  const diff = await ctx.provider.diff('dispatcher', buildUrn('Token', 'dispatcher'), read.props, {
    name: 'dispatcher',
    scope: 'read',
    sshKeys: [SSH_KEY_FIXTURES.relay.key],
  });

  expect(diff.changes).toBe(false);
});

test('it deletes the token, and succeeds when it is already gone', async () => {
  const ctx = await setupTest();

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
  });

  await ctx.provider.delete('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  const tokens = await ctx.impd.client.tokens.list();

  expect(tokens.map((token) => token.name)).toStrictEqual([]);

  await expect(
    ctx.provider.delete('dispatcher', buildUrn('Token', 'dispatcher'), created.outs),
  ).resolves.toBeUndefined();
});

test('it calls no procedure in a preview of a create or an update', async () => {
  const ctx = await setupTest();

  const before = ctx.impd.calls.length;
  const inputs = { name: 'dispatcher', scope: 'read' };

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), inputs, true);

  await ctx.provider.update(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    { ...inputs, sshKeyFingerprints: [] },
    inputs,
    true,
  );

  expect(created.outs).toStrictEqual({
    ...inputs,
    secret: UNKNOWN,
    sshKeyFingerprints: UNKNOWN,
  });

  expect(ctx.impd.calls.length).toBe(before);
});

test('it reads the current generation of each secret that an imported token may grant', async () => {
  const ctx = await setupTest();

  const added = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  await ctx.impd.client.tokens.create({
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: ['relay-key'],
  });

  const read = await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), {});

  const diff = await ctx.provider.diff('dispatcher', buildUrn('Token', 'dispatcher'), read.props, {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: added.generation }],
  });

  expect(findOut(read.props, 'grantable')).toStrictEqual([
    { name: 'relay-key', generation: added.generation },
  ]);

  expect(diff.changes).toBe(false);
});

test('it takes a program that names a secret with no generation as the state holds it', async () => {
  const ctx = await setupTest();

  const added = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: added.generation }],
  });

  const diff = await ctx.provider.diff(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    {
      name: 'dispatcher',
      scope: 'manage',
      imps: ['disp-*'],
      grantable: ['relay-key'],
    },
  );

  expect(diff.changes).toBe(false);
});

test('it reads a token without listing the secrets when the state holds each reference', async () => {
  const ctx = await setupTest();

  const first = await ctx.impd.client.secrets.add({
    name: 'relay-key',
    value: 'dummy-one',
    preset: 'github',
  });

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'manage',
    imps: ['disp-*'],
    grantable: [{ name: 'relay-key', generation: first.generation }],
  });

  const before = ctx.impd.calls.length;

  await ctx.provider.read('dispatcher', buildUrn('Token', 'dispatcher'), created.outs);

  expect(ctx.impd.calls.slice(before).map((call) => call.procedure)).toStrictEqual(['tokens/list']);
});

test('it rotates one SSH key of a token that holds the most keys', async () => {
  const ctx = await setupTest();

  const keys = Array.from({ length: 16 }, (_, index) => buildSSHKey(index + 1));

  const created = await ctx.provider.create(buildUrn('Token', 'dispatcher'), {
    name: 'dispatcher',
    scope: 'read',
    sshKeys: keys,
  });

  const updated = await ctx.provider.update(
    'dispatcher',
    buildUrn('Token', 'dispatcher'),
    created.outs,
    { name: 'dispatcher', scope: 'read', sshKeys: [...keys.slice(1), buildSSHKey(17)] },
  );

  const tokens = await ctx.impd.client.tokens.list();

  const held = tokens.find((token) => token.name === 'dispatcher');
  const fingerprints = held?.sshKeys.map((key) => key.fingerprint).toSorted();

  const [dropped = '', ...kept] = z
    .array(z.string())
    .parse(findOut(created.outs, 'sshKeyFingerprints'));

  expect(fingerprints).toHaveLength(16);
  expect(fingerprints).toIncludeAllMembers(kept);
  expect(fingerprints).not.toContain(dropped);
  expect(findOut(updated.outs, 'sshKeyFingerprints')).toIncludeAllMembers(kept);
});

test('it keeps project grants through refresh and replaces a token when its project changes', async () => {
  const ctx = await setupTest();

  const urn = buildUrn('Token', 'courier');
  const inputs = { name: 'courier', grants: [{ scope: 'manage', on: { projects: ['orchard'] } }] };

  const created = await ctx.provider.create(urn, inputs);
  const read = await ctx.provider.read(created.id, urn, created.outs);

  expect(read.inputs).toStrictEqual(inputs);

  const unchanged = await ctx.provider.diff(created.id, urn, read.props, inputs);

  expect(unchanged.changes).toBe(false);

  const changed = await ctx.provider.diff(created.id, urn, read.props, {
    name: 'courier',
    grants: [{ scope: 'manage', on: { projects: ['harbor'] } }],
  });

  expect(changed).toStrictEqual({ changes: true, replaces: ['grants'], deleteBeforeReplace: true });
});

test('it waits for an unknown project during preview', async () => {
  const ctx = await setupTest();

  const inputs = { name: 'courier', grants: [{ scope: 'manage', on: { projects: [UNKNOWN] } }] };

  const checked = await ctx.provider.check(buildUrn('Token', 'courier'), {}, inputs);

  expect(checked.failures).toStrictEqual([]);
});

test.each([
  { scope: 'read', grants: [{ scope: 'manage', on: 'all' }] },
  { imps: ['shop-*'], grants: [{ scope: 'manage', on: 'all' }] },
  { grants: [] },
  { grants: [{ scope: 'manage', on: 'self' }] },
  { grants: [{ scope: 'manage', on: { project: 'orchard' } }] },
  {},
])('it rejects invalid token access %j', async (access) => {
  const ctx = await setupTest();

  const checked = await ctx.provider.check(
    buildUrn('Token', 'courier'),
    {},
    { name: 'courier', ...access },
  );

  expect(checked.failures?.length).toBeGreaterThan(0);
});

test('it lets a project token create an imp and see only its own project', async () => {
  const ctx = await setupTest();

  await ctx.impd.seedImage('base');

  await createReadyImp(ctx.impd.client, { name: 'barge', project: 'harbor' });

  const created = await ctx.provider.create(buildUrn('Token', 'courier'), {
    name: 'courier',
    grants: [{ scope: 'manage', on: { projects: ['orchard'] } }],
  });

  const token = z.string().parse(findOut(findOut(created.outs, 'secret'), 'value'));
  const courier = createImpClient({ url: ctx.impd.url, token });

  await createReadyImp(courier, { name: 'pear', project: 'orchard' });

  const listed = await courier.imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['pear']);
});

test('it keeps the token when grants and selector entries change order', async () => {
  const ctx = await setupTest();

  const urn = buildUrn('Token', 'courier');
  const read = { scope: 'read', on: 'all' };
  const manage = { scope: 'manage', on: { projects: ['orchard', 'harbor'] } };

  const created = await ctx.provider.create(urn, { name: 'courier', grants: [manage, read] });

  const diff = await ctx.provider.diff(created.id, urn, created.outs, {
    name: 'courier',
    grants: [read, { scope: 'manage', on: { projects: ['harbor', 'orchard'] } }],
  });

  expect(diff.changes).toBe(false);
});
