import { tryImpdSocket } from './try-impd-socket';

export function tryExecSocket(
  port: string,
  query: string,
  name = 'dev',
  headers: Readonly<Record<string, string>> = {},
): Promise<string> {
  return tryImpdSocket(port, '/exec', query, {
    headers,
    frame: { type: 'start', name, argv: ['true'], tty: false },
  });
}
