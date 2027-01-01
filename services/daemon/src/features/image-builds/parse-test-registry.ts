interface TestRegistryEnv {
  readonly IMP_BUILD_TEST_REGISTRY?: string | undefined;
  readonly IMP_BUILD_TEST_REGISTRY_CA?: string | undefined;
  readonly IMP_E2E?: '1' | undefined;
}

interface TestRegistryConfig {
  readonly name: string;
  readonly port: number;
  readonly caPath: string;
}

export function parseTestRegistry(parsed: TestRegistryEnv): TestRegistryConfig | null {
  const registry = parsed.IMP_BUILD_TEST_REGISTRY;
  const caPath = parsed.IMP_BUILD_TEST_REGISTRY_CA;

  if (registry === undefined && caPath === undefined) {
    return null;
  }

  if (parsed.IMP_E2E !== '1') {
    throw new Error(
      'IMP_BUILD_TEST_REGISTRY opens a private address to builders, and only an e2e host may set it',
    );
  }

  if (registry === undefined || caPath === undefined) {
    throw new Error(
      'IMP_BUILD_TEST_REGISTRY and IMP_BUILD_TEST_REGISTRY_CA go together; set both or neither',
    );
  }

  const colon = registry.lastIndexOf(':');
  const port = Number(registry.slice(colon + 1));

  if (port < 1 || port > 65_535) {
    throw new Error(`IMP_BUILD_TEST_REGISTRY has no valid port: ${registry}`);
  }

  return { name: registry.slice(0, colon), port, caPath };
}
