import type { AuthAnswer, WayIn } from '../../../services/access/auth/types';
import type { ImpdMcpAuth } from './create-impd-mcp-auth';
import { recordSecurityEvent } from './record-security-event';

const ABSENT: AuthAnswer = { kind: 'absent' };

// RFC 9110 reads the scheme in any case.
const BEARER_PATTERN = /^Bearer (?<token>\S+)$/iv;

// An access token that the OAuth server gave a client, or a service client's token.
export function createOAuthWayIn(oauth: Pick<ImpdMcpAuth, 'server' | 'readCaller'>): WayIn {
  return (options) => ({
    on: ['public'],
    authenticate: async (request) => {
      if (oauth.server === null) {
        return ABSENT;
      }

      const recordRefusal = (reason: string) => {
        recordSecurityEvent({
          kind: 'bearer',
          outcome: 'rejected',
          reason,
          path: new URL(request.url).pathname,
          requester: {
            socketAddress: options.peer,
            connectingIP: null,
            userAgent: request.headers.get('user-agent'),
          },
        });
      };

      const authorization = request.headers.get('authorization');

      if (authorization === null) {
        recordRefusal('missing');

        return ABSENT;
      }

      const token = BEARER_PATTERN.exec(authorization)?.groups?.['token'];

      if (token === undefined) {
        recordRefusal('malformed');

        return { kind: 'refused', message: 'the authorization header holds no bearer token' };
      }

      const access = await oauth.server.verify(token);

      if (access === null) {
        recordRefusal('invalid_token');

        return { kind: 'refused', message: 'the access token is unknown, expired or revoked' };
      }

      // the grant, or the token that approved it, can go after the check above
      const principal = await oauth.readCaller(access);

      return principal === null
        ? { kind: 'refused', message: 'the grant or its approving token is gone' }
        : { kind: 'principal', principal };
    },
  });
}
