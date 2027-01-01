/**
 * A failure a caller branches on, rather than parses prose for.
 *
 * Exit code **2**: `finish` paused and changed nothing — the slot is still busy, the branch still
 * exists, and the slot is still marked busy. Do what the message names (edit a file, discard some dirt)
 * and run the *same* command again.
 *
 * Exit code **3**: the thing a caller pointed at is not this pool's. Nothing was changed, and
 * running the same command again will not help — the locator is simply not ours.
 *
 * Exit 1 is everything else: a failure a re-run alone will not fix (no slot, wrong branch, a hook
 * that threw).
 */
export class CodedError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode: number) {
    super(message)
    this.exitCode = exitCode
  }
}

export class PausedError extends CodedError {
  constructor(message: string) {
    super(message, 2)
  }
}

/** A `--path` / `--branch` locator that resolves to no slot in this pool. */
export class NotMineError extends CodedError {
  constructor(message: string) {
    super(message, 3)
  }
}

/** The code a command exits with: the error's own when it has one, 1 for everything else. */
export function exitCodeOf(err: unknown): number {
  return err instanceof CodedError
    ? err.exitCode
    : 1
}

/**
 * Re-throw with a command prefix (`abandon failed: …`), keeping the code. A wrapper that turned
 * exit 2 or 3 into a plain `Error` would make the one thing a caller branches on disappear.
 */
export function wrapError(prefix: string, err: unknown): Error {
  const text = `${prefix}: ${err instanceof Error
    ? err.message
    : String(err)}`
  if (err instanceof NotMineError)
    return new NotMineError(text)
  if (err instanceof PausedError)
    return new PausedError(text)
  return new Error(text)
}
