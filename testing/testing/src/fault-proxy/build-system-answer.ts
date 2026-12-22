import { isRecord } from './is-record';

interface SystemOverrides {
  readonly version?: string;
  readonly features?: Readonly<Record<string, boolean>>;
  readonly isEgressEnforced?: boolean;
}

// system.info and system.features answer with the version, system.features with the feature flags
// too, and system.info alone with egress
export function buildSystemAnswer(text: string, overrides: Readonly<SystemOverrides>): string {
  const parsed: unknown = JSON.parse(text);

  if (!isRecord(parsed) || !isRecord(parsed['json'])) {
    return text;
  }

  const json = parsed['json'];
  const features = json['features'];

  return JSON.stringify({
    ...parsed,
    json: {
      ...json,
      ...(overrides.version !== undefined && { version: overrides.version }),
      ...(overrides.features !== undefined &&
        isRecord(features) && { features: { ...features, ...overrides.features } }),
      ...(overrides.isEgressEnforced !== undefined &&
        isRecord(json['egress']) && {
          egress: { ...json['egress'], isEnforced: overrides.isEgressEnforced },
        }),
    },
  });
}
