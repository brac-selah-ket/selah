import { beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { DiscordMessage } from '@/lib/discord-sync/discord-client';

const state = vi.hoisted(() => ({
  messages: [] as DiscordMessage[],
  reactions: [] as Array<{ messageId: string; emoji: string }>,
  updates: [] as Array<Record<string, unknown>>,
  ownBotId: null as string | null,
}));

vi.mock('@/lib/cron-auth', () => ({ isCronAuthorized: () => true }));
vi.mock('@/lib/cache/invalidation', () => ({ expireWorshipPrepSundayDate: vi.fn() }));
vi.mock('@/lib/discord-sync/spell-checker', () => ({ correctSpelling: async (value: string) => value }));
vi.mock('@/lib/discord-sync/worship-prep-notifications', () => ({
  checkAndSendWorshipPrepReadyNotification: async () => ({ success: true, status: 'not-ready' }),
}));
vi.mock('@/lib/discord-sync/google-sheets', () => ({
  findRowByDate: async () => 7,
  updateWorshipData: async (_sheet: string, _row: number, data: Record<string, unknown>) => {
    state.updates.push(data);
  },
}));
vi.mock('@/lib/discord-sync/discord-client', () => ({
  getChannel: async () => ({ guild_id: 'guild' }),
  getActiveForumThreads: async () => [{ id: 'thread', name: '270103 예배 준비', parent_id: 'forum' }],
  getThreadMessages: async () => state.messages,
  getOwnBotUserId: async () => state.ownBotId,
  addMessageReaction: async (_channel: string, messageId: string, emoji: string) => {
    state.reactions.push({ messageId, emoji });
  },
}));

const { GET } = await import('@/app/api/cron/discord/parse-comments/route');

function message(id: string, content: string, bot: boolean): DiscordMessage {
  return {
    id,
    channel_id: 'thread',
    content,
    timestamp: '2026-12-28T00:00:00.000Z',
    author: { id: bot ? 'bot' : 'person', username: bot ? 'selah' : 'person', bot },
    reactions: [],
  };
}

beforeEach(() => {
  vi.stubEnv('DISCORD_CHANNEL_ID', 'forum');
  vi.stubEnv('DISCORD_GUILD_ID', 'guild');
  state.reactions = [];
  state.updates = [];
  state.ownBotId = null;
});

test('parse-comments reads the plan template, ignores the plan comment, and lets people win', async () => {
  // Discord lists newest first: the person typed 제목 after the bot posted its template.
  state.messages = [
    message('person', '제목: 사람이 정한 제목', false),
    message('comment', '❓ 연간계획 2027년 1월 1주 (1/3 주일)\n확인 필요:\n- 메모: 찬양팀 일정 다시 확인', true),
    message('template', '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들', true),
    message('opening', '**2027년 01월 03일** 예배 준비 스레드입니다.\n\n말씀: 창1:1~3\n제목: 설교 제목 예시', true),
  ];

  const body = await (await GET(new NextRequest('http://localhost/api/cron/discord/parse-comments'))).json();

  expect(body.success).toBe(true);
  expect(state.updates).toEqual([{ scripture: '마 16:13~19', title: '사람이 정한 제목' }]);
  expect(state.reactions.map((reaction) => reaction.messageId).sort()).toEqual(['person', 'template']);
});

test('a person\'s 찬양 in the same batch beats the conti praise template', async () => {
  state.messages = [
    message('person-songs', '찬양: 사람곡1 - 사람곡2', false),
    message('praise', '찬양: 콘티곡1 - 콘티곡2', true),
  ];

  await GET(new NextRequest('http://localhost/api/cron/discord/parse-comments'));

  expect(state.updates).toEqual([{ songs: ['사람곡1', '사람곡2'] }]);
});

test('once the bot knows its own user id, another bot\'s 말씀/제목 lines are not read', async () => {
  state.ownBotId = 'bot';
  const other = message('other', '제목: 다른 봇 회의요약 조각', true);
  other.author = { id: 'other-bot', username: 'other', bot: true };
  state.messages = [other, message('template', '말씀: 마 16:13-19', true)];

  await GET(new NextRequest('http://localhost/api/cron/discord/parse-comments'));

  expect(state.updates).toEqual([{ scripture: '마 16:13~19' }]);
  expect(state.reactions.map((reaction) => reaction.messageId)).toEqual(['template']);
});

test('selah\'s own 찬양 template keeps being read once its user id is known', async () => {
  state.ownBotId = 'bot';
  state.messages = [message('praise', '찬양: 콘티곡1 - 콘티곡2', true)];

  await GET(new NextRequest('http://localhost/api/cron/discord/parse-comments'));

  expect(state.updates).toEqual([{ songs: ['콘티곡1', '콘티곡2'] }]);
  expect(state.reactions.map((reaction) => reaction.messageId)).toEqual(['praise']);
});
