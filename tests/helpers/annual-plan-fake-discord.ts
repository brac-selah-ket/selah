// In-memory stand-in for the parts of discord-client the prefill uses, so tests
// can run the same thread through prefill several times and see what piles up.

import type { DiscordMessage } from '@/lib/discord-sync/discord-client';

export interface FakeDiscord {
  messages: Map<string, DiscordMessage[]>;
  calls: Array<{ op: string; channelId: string; messageId?: string; content?: string; emoji?: string }>;
  /** What GET /users/@me answers; null stands for a failed lookup. */
  ownBotId: string | null;
  getOwnBotUserId(): Promise<string | null>;
  human(threadId: string, content: string): void;
  /** A message from some other bot in the server, not selah. */
  otherBot(threadId: string, content: string): void;
  botMessages(threadId: string): DiscordMessage[];
  getThreadMessages(threadId: string): Promise<DiscordMessage[]>;
  sendChannelMessage(channelId: string, content: string): Promise<{ id: string }>;
  sendThreadMessage(channelId: string, content: string): Promise<{ id: string }>;
  editThreadMessage(channelId: string, messageId: string, content: string): Promise<{ id: string }>;
  addMessageReaction(channelId: string, messageId: string, emoji: string): Promise<void>;
  removeOwnMessageReaction(channelId: string, messageId: string, emoji: string): Promise<void>;
  reset(): void;
}

export function createFakeDiscord(): FakeDiscord {
  let nextId = 1;
  const fake: FakeDiscord = {
    messages: new Map(),
    calls: [],
    ownBotId: 'bot',
    async getOwnBotUserId() {
      return fake.ownBotId;
    },
    human(threadId, content) {
      push(threadId, content, false);
    },
    otherBot(threadId, content) {
      const message = push(threadId, content, true);
      message.author = { id: 'other-bot', username: 'other', bot: true };
    },
    botMessages(threadId) {
      return list(threadId).filter((message) => message.author.bot && message.author.id === 'bot');
    },
    async getThreadMessages(threadId) {
      // Discord returns newest first.
      return structuredClone(list(threadId)).reverse();
    },
    async sendChannelMessage(channelId, content) {
      fake.calls.push({ op: 'send', channelId, content });
      return { id: push(channelId, content, true).id };
    },
    async sendThreadMessage(channelId, content) {
      fake.calls.push({ op: 'send', channelId, content });
      return { id: push(channelId, content, true).id };
    },
    async editThreadMessage(channelId, messageId, content) {
      fake.calls.push({ op: 'edit', channelId, messageId, content });
      const message = find(channelId, messageId);
      message.content = content;
      message.edited_timestamp = new Date().toISOString();
      return { id: messageId };
    },
    async addMessageReaction(channelId, messageId, emoji) {
      fake.calls.push({ op: 'react', channelId, messageId, emoji });
      find(channelId, messageId).reactions = [{ count: 1, me: true, emoji: { name: emoji } }];
    },
    async removeOwnMessageReaction(channelId, messageId, emoji) {
      fake.calls.push({ op: 'unreact', channelId, messageId, emoji });
      const message = find(channelId, messageId);
      message.reactions = (message.reactions ?? []).filter((reaction) => reaction.emoji?.name !== emoji);
    },
    reset() {
      nextId = 1;
      fake.ownBotId = 'bot';
      fake.messages.clear();
      fake.calls.length = 0;
    },
  };

  function list(threadId: string): DiscordMessage[] {
    if (!fake.messages.has(threadId)) fake.messages.set(threadId, []);
    return fake.messages.get(threadId)!;
  }

  function find(threadId: string, messageId: string): DiscordMessage {
    const message = list(threadId).find((candidate) => candidate.id === messageId);
    if (!message) throw new Error(`no message ${messageId}`);
    return message;
  }

  function push(threadId: string, content: string, bot: boolean): DiscordMessage {
    const message: DiscordMessage = {
      id: `m${nextId++}`,
      channel_id: threadId,
      content,
      timestamp: new Date().toISOString(),
      author: { id: bot ? 'bot' : 'person', username: bot ? 'selah' : 'person', bot },
    };
    list(threadId).push(message);
    return message;
  }

  return fake;
}
