import { expect, test } from 'bun:test';
import { buildMockDefinition } from '../../test-utils/core/build-mock-definition';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { toStoredImp } from '../write-imp/to-stored-imp';
import { toImpDefinition } from './to-imp-definition';

test('it uses the digest for an imp that predates image names and leaves out the runtime fields', () => {
  const expected = buildMockDefinition({ needsNewIdentity: true });

  const row = buildMockImpRecord({
    name: expected.name,
    project: expected.project,
    owner: expected.owner,
    labels: expected.labels,
    imageDigest: expected.imageDigest,
    vcpus: expected.vcpus,
    memoryMib: expected.memoryMib,
    maxMemoryMib: expected.maxMemoryMib,
    diskBytes: expected.diskBytes,
    httpPort: expected.httpPort,
    servicePorts: expected.servicePorts,
    isBackedUp: expected.isBackedUp,
    imageName: null,
    cpu: { limit: expected.cpuLimit, weight: expected.cpuWeight },
    isIdentityResetPending: true,
    isDiskGrowPending: true,
  });

  expect(toImpDefinition(toStoredImp(row), expected.coldBoots)).toStrictEqual({
    ...expected,
    imageName: expected.imageDigest,
  });
});
