import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildClockAfter } from './after';
import { createCallRegistry } from './create-call-registry';
import type { McpCaller } from './create-caller-auth';
import { createImpServer } from './create-imp-server';
import type { ImpServerOptions } from './create-imp-server';
import { createCommandStore } from './exec/create-command-store';

export async function runImpStdio(
  options: Readonly<ImpServerOptions>,
  caller: Readonly<McpCaller>,
): Promise<void> {
  const commands = createCommandStore(options.after ?? buildClockAfter(options.clock));
  const calls = createCallRegistry();
  const closed = Promise.withResolvers<void>();

  serveStdio(() => createImpServer(options, caller, calls, commands), {
    transport: calls.createGate(new StdioServerTransport(), closed.resolve),
  });

  await closed.promise;

  await calls.drain();
  await commands.close();
}
