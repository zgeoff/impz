import { startImpTelemetry } from './start-imp-telemetry';

export function createTelemetry() {
  return { name: 'telemetry' as const, start: startImpTelemetry };
}
