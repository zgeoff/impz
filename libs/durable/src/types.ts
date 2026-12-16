export interface DurableLog {
  readonly warning: (message: string, properties: Readonly<Record<string, unknown>>) => void;
}
