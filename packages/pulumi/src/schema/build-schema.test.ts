import { expect, test } from 'bun:test';
import pulumiPackage from '@pulumi/pulumi/package.json' with { type: 'json' };
import * as z from 'zod';
import packageJson from '../../package.json' with { type: 'json' };
import { RESOURCE_NAMES, buildSchema } from './build-schema';
import { buildSdkIndex } from './build-sdk-index';

test('it matches the schema.json that bun run gen wrote', async () => {
  const text = await Bun.file(new URL('../../schema.json', import.meta.url)).text();

  const built = structuredClone(buildSchema(packageJson.version));

  expect(JSON.parse(text)).toStrictEqual(built);
});

test('it names each resource of the SDK in the schema', () => {
  const schema = buildSchema(packageJson.version);
  const resources = z.record(z.string(), z.unknown()).parse(schema['resources']);
  const names = Object.keys(resources).toSorted();

  expect(names).toStrictEqual(RESOURCE_NAMES.map((name) => `impz:index:${name}`));
});

test('it marks the token secret and the secret value as secret in the schema', () => {
  const schema = buildSchema(packageJson.version);
  const secret = z.object({ secret: z.literal(true) });

  const resources = z.object({
    'impz:index:Token': z.object({ properties: z.object({ secret }) }),
    'impz:index:Secret': z.object({ inputProperties: z.object({ value: secret }) }),
  });

  expect(resources.safeParse(schema['resources']).success).toBe(true);
});

test('it matches the SDK index that bun run gen wrote', async () => {
  const text = await Bun.file(new URL('../../sdk/index.ts', import.meta.url)).text();

  expect(text).toBe(buildSdkIndex(RESOURCE_NAMES));
});

test('it gives the schema, the package and the SDK one version', async () => {
  const schemaText = await Bun.file(new URL('../../schema.json', import.meta.url)).text();
  const sdkText = await Bun.file(new URL('../../sdk/package.json', import.meta.url)).text();

  const schema = z.object({ version: z.string() }).parse(JSON.parse(schemaText));

  const sdk = z
    .object({ version: z.string(), pulumi: z.object({ version: z.string() }) })
    .parse(JSON.parse(sdkText));

  expect([schema.version, sdk.version, sdk.pulumi.version]).toStrictEqual([
    packageJson.version,
    packageJson.version,
    packageJson.version,
  ]);
});

test('it pins the Pulumi SDK in the schema and in the SDK manifest to the catalog version', async () => {
  const sdkText = await Bun.file(new URL('../../sdk/package.json', import.meta.url)).text();

  const sdkShape = z.object({ dependencies: z.record(z.string(), z.string()) });
  const sdk = sdkShape.parse(JSON.parse(sdkText));
  const dependenciesShape = z.record(z.string(), z.string());

  const schemaShape = z.object({
    language: z.object({ nodejs: z.object({ dependencies: dependenciesShape }) }),
  });

  const schema = schemaShape.parse(buildSchema(packageJson.version));
  const pinned = { '@pulumi/pulumi': pulumiPackage.version };

  expect(schema.language.nodejs.dependencies).toStrictEqual(pinned);
  expect(sdk.dependencies).toStrictEqual(pinned);
});

test('it holds no version range in the SDK manifest', async () => {
  const text = await Bun.file(new URL('../../sdk/package.json', import.meta.url)).text();

  expect(text).not.toMatch(/"[\^~]/u);
});
