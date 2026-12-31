import { format } from 'node:util';
import type { LogForImp } from '../types';

type Fields = Parameters<ReturnType<LogForImp>['info']>[1];

export function createLogRecorder() {
  const lines: string[] = [];

  const addLine = (level: string, name: string, message: string, fields: Fields): void => {
    const text = message.replaceAll(/\{(?<key>\w+)\}/gu, (_, key: string) =>
      format('%s', fields?.[key]),
    );

    lines.push(`${level} ${name}: ${text}`);
  };

  const log: LogForImp = (name) => ({
    info: (message, fields) => {
      addLine('INFO', name, message, fields);
    },
    warn: (message, fields) => {
      addLine('WARNING', name, message, fields);
    },
  });

  return { lines, log };
}
