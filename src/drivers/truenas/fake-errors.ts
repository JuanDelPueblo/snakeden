/** An error as `format_truenas_error` in rpc.py writes it. The reason repeats the code in brackets. */
export class FakeError extends Error {
  constructor(
    readonly errname: string,
    reason: string,
  ) {
    super(`[${errname}] ${reason}`);
  }
}

/**
 * A mistake in the request. The answer always says EINVAL, and the real error number is only in `extra`
 * (`send_truenas_validation_error` in rpc.py).
 */
export class FakeMistake extends Error {
  readonly extra: [string | null, string, number][];
  constructor(field: string, message: string) {
    super(`[EINVAL] ${field}: ${message}\n`);
    this.extra = [[field, message, 22]];
  }

  static notFound(message: string): FakeMistake {
    const mistake = new FakeMistake("", message);
    mistake.message = `[ENOENT] None: ${message}`;
    mistake.extra[0] = [null, message, 2];
    return mistake;
  }
}
