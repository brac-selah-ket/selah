// Bot messages that parse-comments reads into the DB sheet, told apart by their
// first line. Each sender looks for its own message with its own predicate, so
// the praise template and the annual-plan template never edit each other.

const PRAISE_FIRST_LINE = /^찬양\s*[:：]\s*\S/;
const PLAN_FIRST_LINE = /^(말씀|제목)\s*[:：]\s*\S/;

function firstLine(content: string): string {
  return content.trim().split('\n')[0]?.trim() ?? '';
}

/** `찬양: ...` posted from a conti. */
export function isPraiseTemplateMessage(content: string): boolean {
  return PRAISE_FIRST_LINE.test(firstLine(content));
}

/** `말씀: ...` / `제목: ...` posted from the annual plan. */
export function isPlanTemplateMessage(content: string): boolean {
  return PLAN_FIRST_LINE.test(firstLine(content));
}

/** Any bot message parse-comments should read. The thread's opening message starts with a date, so it never matches. */
export function isBotTemplateMessage(content: string): boolean {
  return isPraiseTemplateMessage(content) || isPlanTemplateMessage(content);
}

export interface MessageAuthorLike {
  id: string;
  bot?: boolean;
}

/**
 * Whether a message was written by selah's own bot. A bot user's id is its
 * application id, so with DISCORD_APPLICATION_ID set another bot's `말씀:` or
 * `찬양:` line is never read into the sheet or edited. Without it, any bot counts,
 * as before.
 */
export function isOwnBotAuthor(
  author: MessageAuthorLike,
  env: Partial<Record<string, string | undefined>> = process.env,
): boolean {
  if (!author.bot) return false;
  const ownId = env.DISCORD_APPLICATION_ID?.trim();
  return ownId ? author.id === ownId : true;
}
