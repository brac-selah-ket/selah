import { fetchWithTimeout } from '@/lib/http/fetch-with-timeout';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

// Every call is bounded so one stalled Discord request cannot burn the whole
// serverless budget and take the rest of the cron down with it. Reads retry
// once; writes never do, so a retry cannot post a duplicate thread or message.
const DISCORD_READ_TIMEOUT_MS = 8000;
const DISCORD_WRITE_TIMEOUT_MS = 10000;

interface DiscordThreadCreateResponse {
  id: string;
  message?: {
    id: string;
  };
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  author: {
    id: string;
    username: string;
    global_name?: string;
    bot?: boolean;
  };
  reactions?: Array<{
    count: number;
    me?: boolean;
    emoji?: {
      name?: string | null;
    };
  }>;
}

interface DiscordThreadListResponse {
  threads: DiscordForumThread[];
}

export interface DiscordForumThread {
  id: string;
  name: string;
  parent_id?: string;
}

export interface DiscordChannel {
  id: string;
  name?: string;
  parent_id?: string;
  guild_id?: string;
}

export interface DiscordSelectOption {
  label: string;
  value: string;
}

// Discord rejects a string select carrying more than 25 options, or a label or
// value longer than 100 characters. The DB_Options roster only ever grows, so
// clamp here rather than letting the 26th name start failing every dropdown.
export const MAX_SELECT_OPTIONS = 25;
export const MAX_SELECT_FIELD_LENGTH = 100;

export function toSelectOptions(options: DiscordSelectOption[]): DiscordSelectOption[] {
  if (options.length > MAX_SELECT_OPTIONS) {
    console.warn(
      `[discord] ${options.length} select options exceed Discord's limit of ${MAX_SELECT_OPTIONS}; dropping the rest`,
    );
  }

  return options.slice(0, MAX_SELECT_OPTIONS).map((option) => ({
    label: option.label.slice(0, MAX_SELECT_FIELD_LENGTH),
    value: option.value.slice(0, MAX_SELECT_FIELD_LENGTH),
  }));
}

export const DISCORD_MESSAGE_LIMIT = 2000;

/**
 * Splits text into messages Discord accepts, breaking at line ends where it can
 * and inside a line only when that line alone is over the limit.
 */
export function splitDiscordMessage(content: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const parts: string[] = [];
  let current: string | null = null;

  for (const line of content.split('\n')) {
    for (const piece of hardWrap(line, limit)) {
      const candidate: string = current === null ? piece : `${current}\n${piece}`;
      if (candidate.length <= limit) {
        current = candidate;
      } else {
        parts.push(current ?? '');
        current = piece;
      }
    }
  }
  if (current !== null) parts.push(current);

  return parts.filter((part) => part.trim().length > 0);
}

function hardWrap(line: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    let cut = limit;
    // Never split a surrogate pair, or an emoji turns into two broken characters.
    if (cut > 1 && /[\uDC00-\uDFFF]/.test(rest[cut])) cut -= 1;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces;
}

function getBotToken(): string {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    throw new Error('DISCORD_BOT_TOKEN is not set');
  }
  return token;
}

function getHeaders(): HeadersInit {
  return {
    Authorization: `Bot ${getBotToken()}`,
    'Content-Type': 'application/json',
  };
}

async function parseDiscordResponse<T>(response: Response, errorPrefix: string): Promise<T> {
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${errorPrefix}: ${response.status} ${body}`);
  }
  return response.json() as Promise<T>;
}

export async function createForumThread(channelId: string, threadName: string, message: string): Promise<DiscordThreadCreateResponse> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}/threads`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({
        name: threadName,
        auto_archive_duration: 10080,
        message: { content: message },
      }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Create forum thread' },
  );

  return parseDiscordResponse<DiscordThreadCreateResponse>(response, 'Failed to create forum thread');
}

export async function sendDropdownMessage(threadId: string, content: string, customId: string, placeholder: string, options: DiscordSelectOption[]) {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${threadId}/messages`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({
        content,
        components: [
          {
            type: 1,
            components: [
              {
                type: 3,
                custom_id: customId,
                placeholder: placeholder,
                options: toSelectOptions(options),
              },
            ],
          },
        ],
      }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Send dropdown message' },
  );

  return parseDiscordResponse<{ id: string }>(response, 'Failed to send dropdown message');
}

export async function sendThreadMessage(threadId: string, content: string): Promise<{ id: string }> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${threadId}/messages`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ content }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Send thread message' },
  );

  return parseDiscordResponse<{ id: string }>(response, 'Failed to send thread message');
}

/** Posts to a channel or thread with mentions disabled, so text a model wrote can never ping @everyone. */
export async function sendChannelMessage(channelId: string, content: string): Promise<{ id: string }> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}/messages`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Send channel message' },
  );

  return parseDiscordResponse<{ id: string }>(response, 'Failed to send channel message');
}

/** Replaces the deferred reply of a slash command. Interaction tokens stop working 15 minutes after the command. */
export async function editInteractionResponse(applicationId: string, interactionToken: string, content: string): Promise<void> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Edit interaction response' },
  );

  await parseDiscordResponse<unknown>(response, 'Failed to edit interaction response');
}

export async function editThreadMessage(threadId: string, messageId: string, content: string): Promise<{ id: string }> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${threadId}/messages/${messageId}`,
    {
      method: 'PATCH',
      headers: getHeaders(),
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Edit thread message' },
  );

  return parseDiscordResponse<{ id: string }>(response, 'Failed to edit thread message');
}

export async function archiveThread(threadId: string): Promise<void> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${threadId}`,
    {
      method: 'PATCH',
      headers: getHeaders(),
      body: JSON.stringify({ archived: true }),
    },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Archive thread' },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to archive thread: ${response.status} ${body}`);
  }
}

/** Discord's maximum page size; getThreadMessages returns at most this many, newest first. */
export const THREAD_MESSAGE_PAGE_SIZE = 100;

export async function getThreadMessages(threadId: string): Promise<DiscordMessage[]> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${threadId}/messages?limit=${THREAD_MESSAGE_PAGE_SIZE}`,
    { method: 'GET', headers: getHeaders() },
    { timeoutMs: DISCORD_READ_TIMEOUT_MS, retries: 1, label: 'Fetch thread messages' },
  );

  return parseDiscordResponse<DiscordMessage[]>(response, 'Failed to fetch thread messages');
}

export async function addMessageReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { method: 'PUT', headers: getHeaders() },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Add message reaction' },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to add message reaction: ${response.status} ${body}`);
  }
}

export async function getChannel(channelId: string): Promise<DiscordChannel> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}`,
    { method: 'GET', headers: getHeaders() },
    { timeoutMs: DISCORD_READ_TIMEOUT_MS, retries: 1, label: 'Fetch channel' },
  );

  return parseDiscordResponse<DiscordChannel>(response, 'Failed to fetch channel');
}

export async function getActiveForumThreads(guildId: string, parentChannelId: string): Promise<DiscordForumThread[]> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/guilds/${guildId}/threads/active`,
    { method: 'GET', headers: getHeaders() },
    { timeoutMs: DISCORD_READ_TIMEOUT_MS, retries: 1, label: 'Fetch active threads' },
  );

  const data = await parseDiscordResponse<DiscordThreadListResponse>(response, 'Failed to fetch active threads');
  return data.threads.filter((thread) => thread.parent_id === parentChannelId);
}

export async function removeOwnMessageReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { method: 'DELETE', headers: getHeaders() },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Remove own message reaction' },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to remove message reaction: ${response.status} ${body}`);
  }
}

export async function deleteChannelMessage(channelId: string, messageId: string): Promise<void> {
  const response = await fetchWithTimeout(
    `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
    { method: 'DELETE', headers: getHeaders() },
    { timeoutMs: DISCORD_WRITE_TIMEOUT_MS, label: 'Delete channel message' },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to delete channel message: ${response.status} ${body}`);
  }
}

let ownBotUserId: Promise<string> | null = null;

/**
 * selah's own bot user id, from GET /users/@me, read once per server instance.
 * Returns null when Discord cannot say (no token, network, 5xx); callers then
 * treat every bot message as their own, as before. A failure is not cached, so
 * the next call tries again.
 */
export async function getOwnBotUserId(): Promise<string | null> {
  ownBotUserId ??= (async () => {
    const response = await fetchWithTimeout(
      `${DISCORD_API_BASE}/users/@me`,
      { method: 'GET', headers: getHeaders() },
      { timeoutMs: DISCORD_READ_TIMEOUT_MS, retries: 1, label: 'Fetch own bot user' },
    );
    const user = await parseDiscordResponse<{ id?: string }>(response, 'Failed to fetch own bot user');
    if (!user.id) throw new Error('Own bot user has no id');
    return user.id;
  })();

  try {
    return await ownBotUserId;
  } catch (error) {
    ownBotUserId = null;
    console.warn('[discord] own bot user id unavailable; treating any bot message as ours', error instanceof Error ? error.message : error);
    return null;
  }
}
