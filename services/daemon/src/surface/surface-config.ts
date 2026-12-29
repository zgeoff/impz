import type { ImpOpsConfig } from '../imp-ops/imp-ops-config';

export interface SurfaceConfig extends ImpOpsConfig {
  readonly dashboardDir: string | null;
}
