import { parseWorshipThreadName } from '@/lib/discord-sync/cron-state';

export interface SmokeTargetChannel {
  id: string;
  name?: string;
  parent_id?: string;
}

/**
 * The smoke script must never post into a real worship thread: parse-comments
 * would read its template into the DB sheet, and deleting the message later
 * does not undo that. Returns why a channel is refused, or null when it is safe.
 */
export function smokeTargetRejection(channel: SmokeTargetChannel, worshipForumId?: string | null): string | null {
  const forumId = worshipForumId?.trim();
  if (forumId && (channel.id === forumId || channel.parent_id === forumId)) {
    return '예배 준비 포럼(DISCORD_CHANNEL_ID)이거나 그 아래 스레드예요.';
  }
  if (channel.name && parseWorshipThreadName(channel.name)) {
    return '이름이 `YYMMDD 예배 준비` 형태인 채널이에요.';
  }
  return null;
}
