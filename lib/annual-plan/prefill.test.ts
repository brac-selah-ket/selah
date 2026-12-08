import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { createFakeDiscord } from '@/tests/helpers/annual-plan-fake-discord';

const discord = vi.hoisted(() => ({ current: null as ReturnType<typeof createFakeDiscord> | null }));
const readSpreadsheetValues = vi.hoisted(() => vi.fn());

vi.mock('@/lib/discord-sync/discord-client', () => {
  const call =
    (name: keyof ReturnType<typeof createFakeDiscord>) =>
    (...args: unknown[]) =>
      (discord.current![name] as (...a: unknown[]) => unknown)(...args);
  return {
    THREAD_MESSAGE_PAGE_SIZE: 100,
    getThreadMessages: call('getThreadMessages'),
    getOwnBotUserId: call('getOwnBotUserId'),
    sendChannelMessage: call('sendChannelMessage'),
    editThreadMessage: call('editThreadMessage'),
    removeOwnMessageReaction: call('removeOwnMessageReaction'),
  };
});
vi.mock('@/lib/discord-sync/google-sheets', () => ({ readSpreadsheetValues }));

discord.current = createFakeDiscord();
const fake = discord.current;

const { PLAN_VALUES } = await import('@/tests/helpers/annual-plan-fixtures');
const { prefillAnnualPlan } = await import('./prefill.ts');
const { loadAnnualPlan } = await import('./sheet.ts');

const THREAD = 'thread-0103';
const SUNDAY = '2027-01-03';
const ENV = { GOOGLE_PLAN_SHEET_ID: 'plan-sheet' };

beforeEach(() => {
  fake.reset();
  readSpreadsheetValues.mockReset();
  readSpreadsheetValues.mockResolvedValue(structuredClone(PLAN_VALUES));
});

test('reads the bot tab by name from the plan spreadsheet', async () => {
  const plan = await loadAnnualPlan(ENV);
  assert.equal(plan.ok, true);
  assert.deepEqual(readSpreadsheetValues.mock.calls[0], ['plan-sheet', "'연간계획_봇'"]);
});

test('send, then skip, then edit: the thread never collects duplicate bot messages', async () => {
  const first = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(first.template.result, 'sent');
  assert.equal(first.comment.result, 'sent');
  assert.deepEqual(
    fake.botMessages(THREAD).map((message) => message.content.split('\n')[0]),
    ['말씀: 마 16:13-19', '❓ 연간계획 2027년 1월 1주 (1/3 주일)'],
  );

  const second = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(second.template.result, 'skipped');
  assert.equal(second.comment.result, 'skipped');

  const changed = structuredClone(PLAN_VALUES);
  const titleColumn = changed[0].indexOf('제목');
  const worshipRow = changed.findIndex((row) => row.includes('w-0103'));
  changed[worshipRow][titleColumn] = '마 16:13-20\n“예수는 그리스도”';
  readSpreadsheetValues.mockResolvedValue(changed);

  const third = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(third.template.result, 'edited');
  assert.equal(third.comment.result, 'edited');
  assert.equal(fake.botMessages(THREAD).length, 2);
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-20\n제목: 예수는 그리스도');
});

test('an edited template that was already parsed is handed back to parse-comments', async () => {
  const first = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  await fake.addMessageReaction(THREAD, first.template.messageId!, '✅');

  const changed = structuredClone(PLAN_VALUES);
  const worshipRow = changed.findIndex((row) => row.includes('w-0103'));
  changed[worshipRow][changed[0].indexOf('제목')] = '마 16:13-20\n“예수는 그리스도”';
  readSpreadsheetValues.mockResolvedValue(changed);

  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.reparse, true);
  // Reactions first, edit second.
  assert.deepEqual(
    fake.calls.slice(-3).map((call) => call.op),
    ['unreact', 'edit', 'edit'],
  );
  assert.deepEqual(fake.calls.at(-3), { op: 'unreact', channelId: THREAD, messageId: first.template.messageId, emoji: '✅' });
  assert.deepEqual(fake.botMessages(THREAD)[0].reactions, []);
});

test('what a person typed stays theirs', async () => {
  fake.human(THREAD, '제목: 사람이 정한 제목');
  const partial = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(partial.template.result, 'sent');
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-19');

  // Once both keys are human, the bot's template is left exactly as it was.
  fake.human(THREAD, '말씀: 요 1:1');
  const both = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(both.template.result, 'skipped');
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-19');

  fake.reset();
  fake.human(THREAD, '말씀: 요 1:1\n제목: 다 사람이 씀');
  const none = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(none.template.result, 'skipped');
  assert.equal(none.template.messageId, null);
  assert.equal(fake.botMessages(THREAD).length, 1);
  assert.ok(fake.botMessages(THREAD)[0].content.startsWith('❓ 연간계획'));
});

test('an unreadable plan leaves a ⚠️ comment and no template', async () => {
  readSpreadsheetValues.mockRejectedValue(new Error('403 PERMISSION_DENIED'));
  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'skipped');
  assert.equal(result.comment.result, 'sent');
  assert.equal(result.preview.planError, 'read-failed');
  assert.match(fake.botMessages(THREAD)[0].content, /^⚠️ 연간계획 .*\n.*\n사유: 시트를 읽지 못했어요\(권한 또는 네트워크\)\./);
  assert.doesNotMatch(fake.botMessages(THREAD)[0].content, /403|PERMISSION/);

  const missing = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan({}));
  assert.equal(missing.comment.result, 'edited');
  assert.match(fake.botMessages(THREAD)[0].content, /GOOGLE_PLAN_SHEET_ID가 설정되지 않았어요/);
});

test('a sheet outage does not wipe a comment an earlier run filled in', async () => {
  await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  const before = fake.botMessages(THREAD).map((message) => message.content);

  readSpreadsheetValues.mockRejectedValue(new Error('timeout'));
  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'skipped');
  assert.equal(result.comment.result, 'skipped');
  assert.equal(result.preview.planError, 'read-failed');
  assert.deepEqual(fake.botMessages(THREAD).map((message) => message.content), before);
});

function changedTitle(title: string) {
  const changed = structuredClone(PLAN_VALUES);
  const worshipRow = changed.findIndex((row) => row.includes('w-0103'));
  changed[worshipRow][changed[0].indexOf('제목')] = title;
  return changed;
}

test('a failed reaction removal leaves the old template, and the next run converges', async () => {
  const first = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  await fake.addMessageReaction(THREAD, first.template.messageId!, '✅');
  readSpreadsheetValues.mockResolvedValue(changedTitle('마 16:13-20\n“예수는 그리스도”'));

  const unreact = vi.spyOn(fake, 'removeOwnMessageReaction').mockRejectedValueOnce(new Error('429'));
  await assert.rejects(prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV)));
  // Nothing half-done: old text, old ✅, so the difference is still visible.
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-19\n제목: 예수, 그리스도 하나님의 아들');
  assert.equal(fake.botMessages(THREAD)[0].reactions?.[0]?.emoji?.name, '✅');

  const retry = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(retry.template.result, 'edited');
  assert.equal(retry.reparse, true);
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-20\n제목: 예수는 그리스도');
  assert.deepEqual(fake.botMessages(THREAD)[0].reactions, []);
  unreact.mockRestore();
});

test('a template that only lost a key keeps its ✅ and is not re-parsed', async () => {
  const first = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  await fake.addMessageReaction(THREAD, first.template.messageId!, '✅');
  fake.human(THREAD, '제목: 사람이 정한 제목');

  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'edited');
  assert.equal(result.reparse, false);
  assert.equal(result.sheetPending, false);
  assert.equal(fake.botMessages(THREAD)[0].content, '말씀: 마 16:13-19');
  assert.equal(fake.botMessages(THREAD)[0].reactions?.[0]?.emoji?.name, '✅');
  assert.equal(fake.calls.some((call) => call.op === 'unreact'), false);
});

test('a thread with a full page of messages gets no template, so nothing out of sight is duplicated or overridden', async () => {
  for (let index = 0; index < 100; index += 1) fake.human(THREAD, `잡담 ${index}`);

  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'skipped');
  assert.equal(result.comment.result, 'sent');
  assert.equal(fake.botMessages(THREAD).length, 1);
  assert.match(fake.botMessages(THREAD)[0].content, /^❓ 연간계획[\s\S]*메시지가 많아\(100개 이상\) 말씀\/제목 템플릿은 생략했어요/);
});

test('another bot\'s 말씀/제목 message is never edited once the bot knows its own user id', async () => {
  fake.otherBot(THREAD, '제목: 다른 봇이 쓴 줄');
  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'sent');
  assert.equal(fake.calls.some((call) => call.op === 'edit'), false);
  assert.equal(fake.messages.get(THREAD)![0].content, '제목: 다른 봇이 쓴 줄');
});

test('without its own user id the bot falls back to treating any bot message as its own', async () => {
  fake.ownBotId = null;
  fake.otherBot(THREAD, '제목: 다른 봇이 쓴 줄');
  const result = await prefillAnnualPlan(THREAD, SUNDAY, await loadAnnualPlan(ENV));
  assert.equal(result.template.result, 'edited');
  assert.equal(result.template.messageId, fake.messages.get(THREAD)![0].id);
});
