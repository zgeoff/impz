import { expect, test } from 'bun:test';
import { buildMockNewImp } from './build-mock-new-imp';

test('it builds a default new imp', () => {
  expect(buildMockNewImp()).toStrictEqual({
    name: expect.toSatisfy((name: string) => /^[a-z]{8}$/u.test(name)),
    imageName: expect.toBeString(),
    imageArtifactId: null,
    imageDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    vcpus: expect.toBeWithin(1, 5),
    memoryMib: expect.toBeOneOf([256, 512, 1024, 2048]),
    slot: 0,
    ip: '10.66.0.2',
  });
});

test('it applies overrides on top of the defaults', () => {
  const imp = buildMockNewImp({
    id: 'b',
    name: 'stuck',
    imageName: 'base',
    imageArtifactId: 'image-1',
    imageDigest: 'sha256:1111',
    vcpus: 2,
    memoryMib: 768,
    slot: 20,
    ip: '10.66.0.82',
    kind: 'builder',
  });

  expect(imp).toStrictEqual({
    id: 'b',
    name: 'stuck',
    imageName: 'base',
    imageArtifactId: 'image-1',
    imageDigest: 'sha256:1111',
    vcpus: 2,
    memoryMib: 768,
    slot: 20,
    ip: '10.66.0.82',
    claimColumns: {
      claim_feature: 'images',
      claim_key: 'builder/b',
      claim_owner_may: 'run',
      claim_hidden: 1,
      claim_refusal: JSON.stringify({
        kind: 'refused',
        code: 'PRECONDITION_FAILED',
        message:
          'stuck is an image builder that impd made for one build; impd removes it when the build ends',
      }),
    },
  });
});
