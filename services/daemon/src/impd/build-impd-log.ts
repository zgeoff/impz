import type { Log } from '../core/tables/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { ImpdArea } from '../platform/process/get-impd-logger';

interface ImpdLog extends Log {
  readonly debug: Log['info'];
}

export function buildImpdLog(area: ImpdArea): ImpdLog {
  const logger = getImpdLogger(area);

  return {
    debug: (message, fields) => {
      logger.debug(message, fields ?? {});
    },
    info: (message, fields) => {
      logger.info(message, fields ?? {});
    },
    warn: (message, fields) => {
      logger.warning(message, fields ?? {});
    },
    error: (message, fields) => {
      logger.error(message, fields ?? {});
    },
  };
}
