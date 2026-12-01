import { faker } from '@faker-js/faker';
import type { TemplateRestorePlan } from '../../vm/backends/firecracker/create-template-vm';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';

type TemplateRestorePlanOverrides = Partial<Omit<TemplateRestorePlan, 'paths' | 'claim'>> & {
  readonly paths?: Partial<TemplateRestorePlan['paths']>;
  readonly claim?: Partial<TemplateRestorePlan['claim']>;
};

export function buildMockTemplateRestorePlan(
  overrides: TemplateRestorePlanOverrides = {},
): TemplateRestorePlan {
  const { paths: pathOverrides, claim: claimOverrides, ...rest } = overrides;
  const impId = pathOverrides?.impId ?? faker.string.alphanumeric({ length: 12, casing: 'lower' });
  const paths = { ...buildImpPaths('/data', impId), ...pathOverrides };
  const templateDir = `/data/templates/${faker.string.hexadecimal({ length: 12, casing: 'lower', prefix: '' })}`;

  return {
    firecrackerBin: 'firecracker',
    paths,
    vmstate: `${templateDir}/vmstate`,
    memFile: `${templateDir}/mem`,
    hugePages: 'None',
    systemDrivePath: `/data/system/drives/${faker.string.hexadecimal({ length: 64, casing: 'lower', prefix: '' })}.squashfs`,
    placeholderPath: `${templateDir}/placeholder.ext4`,
    diskPath: paths.disk,
    tap: `imp-${faker.string.alphanumeric({ length: 6, casing: 'lower' })}`,
    cgroup: null,
    jail: null,
    diskReady: Promise.resolve(faker.number.int({ min: 1, max: 64 }) * 1024 ** 3),
    claim: {
      id: paths.impId,
      hostname: faker.internet.domainWord(),
      ip: '10.66.0.2/30',
      gw: '10.66.0.1',
      ip6: null,
      gw6: null,
      dns: ['1.1.1.1'],
      mac: faker.internet.mac(),
      seed: new Uint8Array(64),
      isIdentityReset: false,
      ...claimOverrides,
    },
    ...rest,
  };
}
