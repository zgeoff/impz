export interface GrowRequest {
  readonly vmId: string;
  readonly id: string;
  readonly name: string;
  readonly mib: number;

  // for a guest on the pool: its base memory, and what it has plugged once this grow lands
  readonly pool?: { readonly baseMib: number; readonly toPluggedMib: number };
}
