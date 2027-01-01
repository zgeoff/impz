// A refusal of backups on its way out of deep work, such as a restore that has downloaded files. Its
// operation keeps the code and the message.
export class BackupError extends Error {
  override name = 'BackupError';

  readonly code: string;

  constructor(code: string, message: string) {
    super(message);

    this.code = code;
  }
}
