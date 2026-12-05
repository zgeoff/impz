export { createHttpTransport } from './http/create-http-transport';

export type {
  HttpTransport,
  HttpTransportOptions,
  McpPrincipal,
} from './http/create-http-transport';

export {
  GuardError,
  buildImpGuard,
  createGrantGuard,
  createPatternGuard,
  pickHighestScope,
} from './imp-guard';

export type { GuardOptions, ImpGuard } from './imp-guard';
export type { ToolClient } from './tools/tool-client';
export { runImpStdio } from './run-imp-stdio';
