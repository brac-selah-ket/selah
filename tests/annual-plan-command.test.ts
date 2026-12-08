import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeDiscord } from '@/tests/helpers/annual-plan-fake-discord';
import { PLAN_VALUES } from '@/tests/helpers/annual-plan-fixtures';

const state = vi.hoisted(() => ({
  fake: null as ReturnType<typeof createFakeDiscord> | null,
  after: vi.fn(),
  editReply: vi.fn(async () => {}),
  getChannel: vi.fn(),
  readSpreadsheetValues: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<typeof import('next/server')>()), after: state.after }));
vi.mock('@/lib/discord-sync/interaction-verify', () => ({ verifyDiscordInteraction: vi.fn(async () => true) }));
vi.mock('@/lib/cache/invalidation', () => ({ expireWorshipPrepSundayDate: vi.fn() }));
vi.mock('@/lib/discord-sync/worship-prep-notifications', () => ({ checkAndSendWorshipPrepReadyNotification: vi.fn() }));
vi.mock('@/lib/discord-sync/google-sheets', () => ({
  updateRoleSelectionInSheet: vi.fn(),
  readSpreadsheetValues: state.readSpreadsheetValues,
}));
vi.mock('@/lib/discord-sync/discord-client', () => ({
  THREAD_MESSAGE_PAGE_SIZE: 100,
  getChannel: state.getChannel,
  addMessageReaction: vi.fn(),
  editInteractionResponse: state.editReply,
  getThreadMessages: (...args: [string]) => state.fake!.getThreadMessages(...args),
  getOwnBotUserId: () => state.fake!.getOwnBotUserId(),
  sendChannelMessage: (...args: [string, string]) => state.fake!.sendChannelMessage(...args),
  editThreadMessage: (...args: [string, string, string]) => state.fake!.editThreadMessage(...args),
  deleteChannelMessage: (...args: [string, string]) => state.fake!.deleteChannelMessage(...args),
}));

state.fake = createFakeDiscord();
const fake = state.fake;
const { POST } = await import('@/app/api/discord/interactions/route');
const { describePrefillResult } = await import('@/lib/annual-plan/command');

function command(channel: Record<string, string>) {
  return new NextRequest('http://localhost/api/discord/interactions', {
    method: 'POST',
    headers: { 'x-signature-ed25519': 'aa', 'x-signature-timestamp': '1' },
    body: JSON.stringify({
      id: '1',
      type: 2,
      application_id: 'app',
      token: 'tok',
      channel_id: channel.id,
      channel,
      data: { name: '연간계획반영' },
    }),
  });
}

async function runDeferredTasks() {
  for (const [task] of state.after.mock.calls) await (task as () => Promise<void>)();
}

beforeEach(() => {
  vi.stubEnv('DISCORD_CHANNEL_ID', 'forum');
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', 'plan-sheet');
  fake.reset();
  state.after.mockReset();
  state.editReply.mockClear();
  state.getChannel.mockReset();
  state.readSpreadsheetValues.mockReset().mockResolvedValue(structuredClone(PLAN_VALUES));
});

afterEach(() => vi.unstubAllEnvs());

test('outside a worship thread the command only explains itself', async () => {
  const elsewhere = await (await POST(command({ id: 'general', name: '잡담', parent_id: 'forum' }))).json();
  expect(elsewhere).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(elsewhere.data.content).toMatch(/예배 준비/);

  const otherForum = await (await POST(command({ id: 't', name: '270103 예배 준비', parent_id: 'other-forum' }))).json();
  expect(otherForum).toMatchObject({ type: 4, data: { flags: 64 } });

  expect(state.after).not.toHaveBeenCalled();
  expect(fake.calls).toEqual([]);
});

test('in a worship thread it defers, prefills, and reports sent / skipped', async () => {
  const thread = { id: 'thread-0103', name: '270103 예배 준비', parent_id: 'forum' };

  const reply = await (await POST(command(thread))).json();
  expect(reply).toEqual({ type: 5, data: { flags: 64 } });
  expect(fake.calls).toEqual([]);

  await runDeferredTasks();
  expect(state.editReply).toHaveBeenLastCalledWith(
    'app',
    'tok',
    expect.stringMatching(/연간계획 반영 \(2027-01-03 주일\)\n- 템플릿: sent\n- 코멘트: sent/),
  );

  state.after.mockReset();
  await POST(command(thread));
  await runDeferredTasks();
  expect(state.editReply).toHaveBeenLastCalledWith('app', 'tok', expect.stringMatching(/템플릿: skipped\n- 코멘트: skipped/));
  expect(fake.botMessages('thread-0103')).toHaveLength(2);
});

test('the thread name is looked up when Discord does not send it', async () => {
  state.getChannel.mockResolvedValue({ id: 'thread-0103', name: '270103 예배 준비', parent_id: 'forum' });
  const reply = await (await POST(command({ id: 'thread-0103' }))).json();
  expect(reply).toEqual({ type: 5, data: { flags: 64 } });
});

function resultFor(
  sundayDate: string,
  template: 'sent' | 'edited' | 'replaced' | 'skipped',
  sheetPending: boolean,
  skip: { skipReason: 'out-of-plan-year' | 'plan-year-unknown' | 'missing-config' | null; planYear: number | null } = {
    skipReason: null,
    planYear: 2027,
  },
) {
  return {
    template: { result: template, messageId: 'm1' },
    comment: { result: 'skipped' as const, messageId: 'm2' },
    sheetPending,
    preview: {
      sundayDate,
      template: null,
      comment: '',
      matchedRowIds: [],
      planError: skip.skipReason === 'missing-config' ? ('missing-config' as const) : null,
      ...skip,
    },
  };
}

test('the reply says plainly when a template will not reach the sheet', () => {
  const now = new Date('2027-01-05T03:00:00Z'); // Tuesday in KST

  expect(describePrefillResult(resultFor('2027-01-03', 'edited', true), now)).toMatch(/지난 주일 스레드예요\. 다가오는 주일 스레드가 열려 있으면 이 템플릿은 주보 시트에 자동 반영되지 않아요/);
  expect(describePrefillResult(resultFor('2027-01-10', 'sent', true), now)).toMatch(/다음 댓글 반영\(2분 간격\) 때 들어가요/);
  expect(describePrefillResult(resultFor('2027-01-10', 'edited', false), now)).toMatch(/값은 그대로라 주보 시트는 다시 쓰지 않았어요/);
  expect(describePrefillResult(resultFor('2027-01-03', 'skipped', false), now)).not.toMatch(/지난 주일/);
  expect(describePrefillResult(resultFor('2027-01-10', 'replaced', true), now)).toMatch(/템플릿: replaced\n- 코멘트: skipped\n- 주보 시트에는 다음 댓글 반영/);
});

test('the reply explains a skipped Sunday instead of listing results', () => {
  expect(describePrefillResult(resultFor('2026-12-27', 'skipped', false, { skipReason: 'out-of-plan-year', planYear: 2027 }))).toBe(
    '연간계획 반영 (2026-12-27 주일)\n- 이 주일은 연간계획(2027년) 범위 밖이에요. 아무것도 올리지 않았어요.',
  );
  expect(describePrefillResult(resultFor('2027-01-03', 'skipped', false, { skipReason: 'missing-config', planYear: null }))).toMatch(
    /연간계획 기능이 꺼져 있어요\. GOOGLE_PLAN_SHEET_ID가 설정되지 않았어요\./,
  );
});

test('in a December 2026 thread the command posts nothing and says the Sunday is out of range', async () => {
  const thread = { id: 'thread-1227', name: '261227 예배 준비', parent_id: 'forum' };
  await POST(command(thread));
  await runDeferredTasks();
  expect(fake.calls).toEqual([]);
  expect(state.editReply).toHaveBeenLastCalledWith('app', 'tok', expect.stringMatching(/이 주일은 연간계획\(2027년\) 범위 밖이에요/));
});

test('without GOOGLE_PLAN_SHEET_ID the command posts nothing and says the feature is off', async () => {
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', '');
  await POST(command({ id: 'thread-0103', name: '270103 예배 준비', parent_id: 'forum' }));
  await runDeferredTasks();
  expect(fake.calls).toEqual([]);
  expect(state.editReply).toHaveBeenLastCalledWith('app', 'tok', expect.stringMatching(/GOOGLE_PLAN_SHEET_ID가 설정되지 않았어요/));
});
