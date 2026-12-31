import { expect, expectTypeOf, test } from 'bun:test';
import { checkpointsCopyPart } from '../../features/checkpoints/checkpoints-copy-part';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { grantsCopyPart } from '../../services/secrets-and-grants/grants/grants-copy-part';
import { defineCopyPart } from './define-copy-part';

test('it requires a rule for every copy path', () => {
  type Rules = Parameters<typeof defineCopyPart>[1];

  interface Complete {
    twin: 'silent';
    same: 'drop';
    kept: 'carry';
  }

  expectTypeOf<Complete>().toExtend<Rules>();
  expectTypeOf<Record<string, never>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Complete, 'twin'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Complete, 'same'>>().not.toExtend<Rules>();
  expectTypeOf<Omit<Complete, 'kept'>>().not.toExtend<Rules>();
});

test.each([
  { path: 'twin', exposure: 'drop', grants: 'silent', checkpoints: 'silent', networks: [] },
  { path: 'same', exposure: 'refuse', grants: 'carry', checkpoints: 'carry', networks: [] },
  { path: 'kept', exposure: 'drop', grants: 'carry', checkpoints: 'carry', networks: ['ceramics'] },
] as const)('it applies policy, exposure, grant and checkpoint rules to a $path copy', (row) => {
  const policy = { mode: 'box', allow: ['packages.example.test'] };

  expect({
    policy: pickCopyPolicy(row.path, { ...policy, networks: ['ceramics'] }),
    exposure: pickCopyExposure(row.path, true).kind,
    grants: grantsCopyPart.pick(row.path, { grants: ['registry'] }).kind,
    checkpoints: checkpointsCopyPart.pick(row.path, [{ id: 'cp-old', label: 'before-update' }])
      .kind,
  }).toStrictEqual({
    policy: { ...policy, networks: row.networks },
    exposure: row.exposure,
    grants: row.grants,
    checkpoints: row.checkpoints,
  });
});

test.each([
  ['carry', { kind: 'carry', value: 'sample' }, { kind: 'carry', value: null }],
  ['drop', { kind: 'drop', value: null }, { kind: 'silent', value: null }],
  ['refuse', { kind: 'refuse', value: null }, { kind: 'silent', value: null }],
  ['silent', { kind: 'silent', value: null }, { kind: 'silent', value: null }],
] as const)('it applies %s to a value and to an absent value', (rule, present, absent) => {
  const part = defineCopyPart('example', { twin: rule, same: 'drop', kept: 'carry' });

  expect([part.pick('twin', 'sample'), part.pick('twin', null)]).toStrictEqual([present, absent]);
});
