export const IMPD_STARTUP_STEPS = [
  'ksm',
  'telemetry',
  'data-dir',
  'database',
  'storage',
  'firewall',
  'imps',
  'reconcile',
  'builders',
  'boot-templates',
  'system-drives',
  'restores',
  'access',
  'creates',
  'checkpoint-restores',
  'moves',
  'api',
  'public-mcp',
  'proxy',
  'https',
  'tailnet-names',
  'broker',
  'ssh',
  'tickers',
  'reconcilers',
  'default-image',
] as const;

export type ImpdStartupStep = (typeof IMPD_STARTUP_STEPS)[number];

export type RunImpdStartupStep = <T>(step: ImpdStartupStep, task: () => T) => T;
