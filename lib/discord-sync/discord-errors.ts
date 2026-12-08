// Kept apart from discord-client so code that only classifies a failure does
// not pull in (or get mocked away with) the HTTP client.

/** Discord answered with a non-2xx status. It refused the request, so a write did not happen. */
export class DiscordHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DiscordHttpError';
    this.status = status;
  }
}

/** The request never left this process (no bot token). */
export class DiscordConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscordConfigError';
  }
}

/**
 * True only when a failed write certainly did not reach Discord: it answered
 * 4xx/5xx, or nothing was sent. A timeout, a dropped connection or an
 * unreadable 2xx body all return false, because Discord may have posted it.
 */
export function isDiscordRefusal(error: unknown): boolean {
  return error instanceof DiscordHttpError || error instanceof DiscordConfigError;
}
