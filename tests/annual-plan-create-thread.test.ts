import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeDiscord } from '@/tests/helpers/annual-plan-fake-discord';
import { PLAN_VALUES } from '@/tests/helpers/annual-plan-fixtures';

const state = vi.hoisted(() => ({
  fake: null as ReturnType<typeof createFakeDiscord> | null,
  activeThreads: [] as Array<{ id: string; name: string; parent_id: string }>,
  createForumThread: vi.fn(),
  archiveThread: vi.fn(),
  sendDropdownMessage: vi.fn(),
  readSpreadsheetValues: vi.fn(),
  readRoleOptionsWithFallback: vi.fn(),
}));

vi.mock('@/lib/cron-auth', () => ({ isCronAuthorized: () => true }));
vi.mock('@/lib/discord-sync/google-sheets', () => ({
  readSpreadsheetValues: state.readSpreadsheetValues,
  readRoleOptionsWithFallback: state.readRoleOptionsWithFallback,
}));
vi.mock('@/lib/discord-sync/discord-client', () => ({
  THREAD_MESSAGE_PAGE_SIZE: 100,
  getChannel: vi.fn(),
  getActiveForumThreads: async () => state.activeThreads,
  createForumThread: state.createForumThread,
  archiveThread: state.archiveThread,
  sendDropdownMessage: state.sendDropdownMessage,
  getThreadMessages: (...args: [string]) => state.fake!.getThreadMessages(...args),
  getOwnBotUserId: () => state.fake!.getOwnBotUserId(),
  sendThreadMessage: (...args: [string, string]) => state.fake!.sendThreadMessage(...args),
  sendChannelMessage: (...args: [string, string]) => state.fake!.sendChannelMessage(...args),
  editThreadMessage: (...args: [string, string, string]) => state.fake!.editThreadMessage(...args),
  deleteChannelMessage: (...args: [string, string]) => state.fake!.deleteChannelMessage(...args),
}));

state.fake = createFakeDiscord();
const fake = state.fake;
const { GET } = await import('@/app/api/cron/discord/create-thread/route');

function cron(query = '') {
  return new NextRequest(`http://localhost/api/cron/discord/create-thread${query}`);
}

beforeEach(() => {
  // Monday 2026-12-28 09:00 local: the upcoming Sunday is 2027-01-03.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 28, 9, 0, 0));
  vi.stubEnv('DISCORD_CHANNEL_ID', 'forum');
  vi.stubEnv('DISCORD_GUILD_ID', 'guild');
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', 'plan-sheet');
  fake.reset();
  state.activeThreads = [];
  state.createForumThread.mockReset().mockResolvedValue({ id: 'new-thread' });
  state.archiveThread.mockReset().mockResolvedValue(undefined);
  state.sendDropdownMessage.mockReset().mockResolvedValue({ id: 'dropdown' });
  state.readRoleOptionsWithFallback.mockReset().mockResolvedValue(['홍길동']);
  state.readSpreadsheetValues.mockReset().mockResolvedValue(structuredClone(PLAN_VALUES));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('a new thread gets the plan template and comment right after it is created', async () => {
  const body = await (await GET(cron())).json();

  expect(body.success).toBe(true);
  expect(state.createForumThread).toHaveBeenCalledOnce();
  expect(body.data.prefill).toMatchObject({ template: 'sent', comment: 'sent', planError: null, error: null });
  expect(fake.botMessages('new-thread').map((message) => message.content.split('\n')[0])).toEqual([
    '말씀: 마 16:13-19',
    '✅ 연간계획 2027년 1월 1주 (1/3 주일)',
  ]);
});

test('an existing thread, even one made by hand, is filled instead of skipped', async () => {
  state.activeThreads = [{ id: 'manual', name: '270103 예배 준비', parent_id: 'forum' }];
  fake.human('manual', '말씀: 요 1:1');

  const body = await (await GET(cron())).json();

  expect(state.createForumThread).not.toHaveBeenCalled();
  expect(body.data).toMatchObject({ threadId: 'manual', created: false, prefill: { template: 'sent', comment: 'sent' } });
  expect(fake.botMessages('manual')[0].content).toBe('제목: 예수, 그리스도 하나님의 아들');

  // The next Monday run (or a retry) changes nothing.
  const again = await (await GET(cron())).json();
  expect(again.data.prefill).toMatchObject({ template: 'skipped', comment: 'skipped' });
  expect(fake.botMessages('manual')).toHaveLength(2);
});

test('without GOOGLE_PLAN_SHEET_ID the feature is off: the thread is created and nothing plan-related is posted', async () => {
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', '');
  state.readRoleOptionsWithFallback.mockRejectedValue(new Error('sheets down'));
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});

  const response = await GET(cron());
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data.created).toBe(true);
  expect(body.data.prefill).toMatchObject({
    template: 'skipped',
    comment: 'skipped',
    skipReason: 'missing-config',
    planError: 'missing-config',
  });
  // Only the existing warning report reaches the thread.
  const contents = fake.botMessages('new-thread').map((message) => message.content);
  expect(contents).toHaveLength(1);
  expect(contents[0]).toMatch(/^⚠️ 스레드는 생성했지만 일부 단계가 실패했습니다\./);
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/annual plan prefill skipped: missing-config/));
  info.mockRestore();
});

test('a sheet that cannot be read still leaves a ⚠️ comment next to the new thread', async () => {
  state.readSpreadsheetValues.mockRejectedValue(new Error('403'));
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const body = await (await GET(cron())).json();

  expect(body.data.created).toBe(true);
  expect(body.data.prefill).toMatchObject({ template: 'skipped', comment: 'sent', planError: 'read-failed', skipReason: null });
  expect(fake.botMessages('new-thread').map((message) => message.content)[0]).toMatch(/^⚠️ 연간계획 2027년 1월 1주/);
});

test('a December 2026 Monday creates the thread but posts nothing from the 2027 plan', async () => {
  vi.setSystemTime(new Date(2026, 11, 21, 9, 0, 0)); // upcoming Sunday 2026-12-27
  vi.spyOn(console, 'info').mockImplementation(() => {});

  const body = await (await GET(cron())).json();

  expect(body.data).toMatchObject({ created: true, sundayDate: '261227' });
  expect(body.data.prefill).toMatchObject({ template: 'skipped', comment: 'skipped', skipReason: 'out-of-plan-year' });
  expect(fake.botMessages('new-thread')).toEqual([]);
});

test('a Discord failure during prefill does not fail the run', async () => {
  const send = vi.spyOn(fake, 'sendChannelMessage').mockRejectedValue(new Error('discord 500'));

  const response = await GET(cron());
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data.created).toBe(true);
  expect(body.data.prefill.error).toMatch(/Annual plan prefill failed/);
  send.mockRestore();
});

test('dry run previews the prefill without sending anything', async () => {
  state.activeThreads = [{ id: 'manual', name: '270103 예배 준비', parent_id: 'forum' }];

  const body = await (await GET(cron('?dryRun=true'))).json();

  expect(state.createForumThread).not.toHaveBeenCalled();
  expect(fake.calls).toEqual([]);
  expect(body.data.prefillPreview).toMatchObject({
    sundayDate: '2027-01-03',
    template: '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들',
    planError: null,
  });
  expect(body.data.prefillPreview.comment).toMatch(/^✅ 연간계획/);
  expect(body.data.prefillPreview.matchedRowIds).toContain('w-0103');
});

test('dry run reports a failed thread read in the preview instead of failing', async () => {
  state.activeThreads = [{ id: 'manual', name: '270103 예배 준비', parent_id: 'forum' }];
  const read = vi.spyOn(fake, 'getThreadMessages').mockRejectedValueOnce(new Error('discord 503'));

  const response = await GET(cron('?dryRun=true'));
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data.prefillPreview.threadMessagesError).toMatch(/Thread messages unavailable: discord 503/);
  expect(body.data.prefillPreview.template).toBe('말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들');
  expect(fake.calls).toEqual([]);
  read.mockRestore();
});

test('dry run still says when GOOGLE_PLAN_SHEET_ID is unset', async () => {
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', '');

  const body = await (await GET(cron('?dryRun=true'))).json();

  expect(body.data.prefillPreview).toMatchObject({ skipReason: 'missing-config', planError: 'missing-config', template: null, comment: null });
  expect(fake.calls).toEqual([]);
});
