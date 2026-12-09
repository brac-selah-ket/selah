import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { PlanReadError, parsePlanSheet, type PlanLoad } from '@/lib/annual-plan/plan';
import {
  REMINDER_MAX_ATTEMPTS,
  isDayBefore,
  parseKst,
  planReminders,
  reminderType,
  splitList,
} from '@/lib/annual-plan/reminders';
import { runPlanReminders, type ReminderRunDeps } from '@/lib/annual-plan/send-reminders';
import { DiscordHttpError } from '@/lib/discord-sync/discord-errors';
import type {
  WorshipPrepNotificationRecord,
  WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));
const { FetchTimeoutError } = await vi.importActual<typeof import('@/lib/http/fetch-with-timeout')>('@/lib/http/fetch-with-timeout');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fetchWithTimeout.mockReset();
});

const HEADER = ['id', '월', '주차', '구분', '제목', '시작일', '종료일', '날짜정밀도', '비고', '메모', '원본행', '리마인드', '발송시각(KST)'];

type Row = Partial<Record<(typeof HEADER)[number], string>>;

function sheet(rows: Row[]): string[][] {
  return [HEADER, ...rows.map((row) => HEADER.map((name) => row[name] ?? ''))];
}

const BASE_ROWS: Row[] = [
  // One source line, two records: the reminder goes out once, for the 활동.
  { id: 'r2', 월: '1월', 주차: '1주', 구분: '예배', 제목: '신입생환영 예배', 시작일: '2027-01-03', 원본행: '12', 리마인드: 'D-7, D-1', '발송시각(KST)': '2026-12-27 20:00, 2027-01-02 20:00' },
  { id: 'r1', 월: '1월', 주차: '1주', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12', 리마인드: 'D-7, D-1', '발송시각(KST)': '2026-12-27 20:00, 2027-01-02 20:00' },
  { id: 'r3', 월: '1월', 주차: '5주', 구분: '활동', 제목: '캄보디아 선교', 시작일: '2027-01-31', 종료일: '2027-02-05', 날짜정밀도: 'range', 원본행: '30', 리마인드: 'D-7, D-1', '발송시각(KST)': '2027-01-24 12:00, 2027-01-30 12:00' },
  { id: 'r4', 월: '2월', 주차: '2주', 구분: '활동', 제목: '겨울 MT', 시작일: '2027-02-13', 원본행: '40', 리마인드: 'D-3', '발송시각(KST)': '확인 필요(D-3, 저녁)' },
  { id: 'r5', 월: '3월', 주차: '1주', 구분: '활동', 제목: '@everyone 봄 수련회 @here', 시작일: '2027-03-06', 원본행: '50', 리마인드: 'D-1', '발송시각(KST)': '2027-03-05 19:00' },
  { id: 'r6', 월: '5월', 주차: '2주', 구분: '활동', 제목: '체육대회', 시작일: '2027-05-09', 원본행: '60', 리마인드: 'D-1', '발송시각(KST)': '2027-05-08 19:00' },
];

const ROWS = parsePlanSheet(sheet(BASE_ROWS));

/** An instant given as KST wall time. */
function kst(text: string): Date {
  const instant = parseKst(text);
  if (!instant) throw new Error(`bad time ${text}`);
  return instant;
}

function plan(now: string, rows = ROWS) {
  return planReminders({ rows, planYear: 2027, now: kst(now) });
}

describe('planReminders', () => {
  test('parses the reminder columns and splits on commas outside parentheses', () => {
    expect(ROWS.find((row) => row.id === 'r1')).toMatchObject({ sourceRow: '12', reminders: 'D-7, D-1' });
    expect(splitList('확인 필요(D-3, 저녁), 2027-01-01 10:00, ')).toEqual(['확인 필요(D-3, 저녁)', '2027-01-01 10:00']);
  });

  test('one source line with several records sends once, for the 활동 row', () => {
    const { due } = plan('2027-01-02 20:10');
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ representativeId: 'r1', rowIds: ['r2', 'r1'], sourceRow: '12', sendAt: '2027-01-02 20:00', offset: 'D-1' });
    expect(due[0].text).toBe('📅 내일 1/3(일) 신입생환영 예배 · 신입생환영회');
  });

  test('without an activity the lowest id represents the group', () => {
    const rows = ROWS.filter((row) => row.sourceRow === '12').map((row) => ({ ...row, category: '예배' }));
    expect(plan('2027-01-02 20:10', rows).due[0].representativeId).toBe('r1');
  });

  test('due on the dot, at 89 minutes, not at 91 or before the time', () => {
    expect(plan('2027-01-02 20:00').due).toHaveLength(1);
    expect(plan('2027-01-02 21:29').due).toHaveLength(1);
    expect(plan('2027-01-02 21:31').due).toHaveLength(0);
    expect(plan('2027-01-02 19:59').due).toHaveLength(0);
  });

  test('a range event several days out says how many days are left', () => {
    const { due } = plan('2027-01-24 12:30');
    expect(due.map((item) => item.text)).toEqual(['📅 1/31(일)~2/5(금) 캄보디아 선교 — 7일 남았어요']);
  });

  test('확인 필요 send times are counted, never sent', () => {
    const result = plan('2027-02-10 20:00');
    expect(result.due).toHaveLength(0);
    expect(result.unresolved).toBe(1);
  });

  test('offsets and times that do not pair up are not guessed at', () => {
    const rows = parsePlanSheet(sheet([{ id: 'x', 월: '1월', 구분: '활동', 제목: 'A', 시작일: '2027-01-03', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00, 2027-01-03 08:00' }]));
    const result = plan('2027-01-02 20:00', rows);
    expect(result.due).toHaveLength(0);
    expect(result.malformed).toBe(2);
  });

  test('send times outside Dec 1 of the prior year .. Dec 31 of the plan year are skipped', () => {
    const rows = parsePlanSheet(sheet([
      { id: 'old', 월: '1월', 구분: '활동', 제목: 'A', 시작일: '2027-01-03', 리마인드: 'D-40', '발송시각(KST)': '2026-11-24 10:00' },
      { id: 'edge', 월: '1월', 구분: '활동', 제목: 'B', 시작일: '2027-01-03', 리마인드: 'D-33', '발송시각(KST)': '2026-12-01 00:00' },
      { id: 'next', 월: '12월', 구분: '활동', 제목: 'C', 시작일: '2027-12-31', 리마인드: 'D+1', '발송시각(KST)': '2028-01-01 00:00' },
    ]));
    expect(plan('2026-11-24 10:30', rows)).toMatchObject({ due: [], outOfYear: 2 });
    expect(plan('2026-12-01 00:30', rows).due.map((item) => item.representativeId)).toEqual(['edge']);
    expect(plan('2028-01-01 00:30', rows).due).toEqual([]);
  });

  test('big event D-1 starts with @everyone; D-7 and small events do not', () => {
    const bigD1 = plan('2027-01-30 12:00').due[0];
    expect(bigD1.mention).toBe(true);
    expect(bigD1.text).toBe('@everyone 📅 내일 1/31(일)~2/5(금) 캄보디아 선교');

    for (const now of ['2027-01-24 12:00', '2027-05-08 19:00']) {
      const item = plan(now).due[0];
      expect(item.mention).toBe(false);
      expect(item.text).not.toMatch(/@everyone|@here|<@&/);
    }
  });

  test('D-1 with a time counts as D-1, D-10 does not', () => {
    expect(isDayBefore('D-1')).toBe(true);
    expect(isDayBefore('d-1 20:00')).toBe(true);
    expect(isDayBefore('D-10')).toBe(false);
    expect(isDayBefore('D-7')).toBe(false);
  });

  test('@everyone and @here in a title cannot ping, even under the big D-1 @everyone prefix', () => {
    const { text, mention } = plan('2027-03-05 19:00').due[0];
    expect(mention).toBe(true);
    expect(text).toBe('@everyone 📅 내일 3/6(토) @\u200beveryone 봄 수련회 @\u200bhere');
    // The prefix is the only live mass mention.
    expect(text.match(/@everyone|@here/g)).toEqual(['@everyone']);
  });

  test('private-looking titles are not echoed', () => {
    const rows = parsePlanSheet(sheet([{ id: 'p', 월: '1월', 구분: '활동', 제목: '새가족 연락처 010-1234-5678', 시작일: '2027-01-03', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00' }]));
    expect(plan('2027-01-02 20:00', rows).due[0].text).toBe('📅 내일 1/3(일) (개인정보로 보이는 내용이라 생략)');
  });

  test('dedupe key: type hashes title|start|offset; sunday_date is the start week Sunday, else 월/주차', () => {
    const item = plan('2027-01-24 12:00').due[0];
    expect(item.type).toBe(reminderType('캄보디아 선교', '2027-01-31', 'D-7'));
    expect(item.type).toMatch(/^plan_reminder:[0-9a-f]{16}$/);
    expect(item.sundayDate).toBe('270131');

    const rows = parsePlanSheet(sheet([
      { id: 'sat', 월: '3월', 구분: '활동', 제목: 'A', 시작일: '2027-03-06', 리마인드: 'D-1', '발송시각(KST)': '2027-03-05 19:00' },
      { id: 'nodate', 월: '3월', 주차: '2주', 구분: '활동', 제목: 'B', 리마인드: 'D-1', '발송시각(KST)': '2027-03-05 19:00' },
    ]));
    const due = plan('2027-03-05 19:00', rows).due;
    expect(due.find((entry) => entry.representativeId === 'sat')?.sundayDate).toBe('270307');
    expect(due.find((entry) => entry.representativeId === 'nodate')?.sundayDate).toBe('270314');
  });
});

// ---------------------------------------------------------------- runner

function memoryStore(initial: WorshipPrepNotificationRecord[] = []) {
  const records = new Map(initial.map((record) => [`${record.sundayDate}|${record.type}`, { ...record }]));
  const writes: string[] = [];
  const store: WorshipPrepNotificationStateStore = {
    async get(sundayDate, type) {
      const record = records.get(`${sundayDate}|${type}`);
      return record ? { ...record } : null;
    },
    async insertPending(record) {
      writes.push('insert');
      const key = `${record.sundayDate}|${record.type}`;
      if (records.has(key)) return null;
      records.set(key, { ...record });
      return { ...record };
    },
    // Same guard as the Turso UPDATE: only a failed row, or a pending one past the stale cutoff, is claimable.
    async claimExisting(existing, input) {
      writes.push('claim');
      const record = [...records.values()].find((entry) => entry.id === existing.id)!;
      const stale = record.status === 'pending' && (!record.lastAttemptAt || record.lastAttemptAt <= input.staleCutoff);
      if (record.status !== 'failed' && !stale) return null;
      Object.assign(record, { status: 'pending', threadId: input.threadId, attempts: input.attempts, lastAttemptAt: input.now });
      return { ...record };
    },
    async markSent(claim, messageId, now) {
      writes.push('sent');
      const record = [...records.values()].find((entry) => entry.id === claim.id)!;
      Object.assign(record, { status: 'sent', messageId, sentAt: now });
    },
    async markFailed(claim) {
      writes.push('failed');
      const record = [...records.values()].find((entry) => entry.id === claim.id)!;
      record.status = 'failed';
    },
  };
  return { store, records, writes };
}

const ENV = { GOOGLE_PLAN_SHEET_ID: 'sheet', DISCORD_COMMUNITY_CHANNEL_ID: 'community' };

function deps(overrides: Partial<ReminderRunDeps> = {}, store = memoryStore()) {
  const send = vi.fn(async () => ({ id: 'msg-1' }));
  const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
  return { send, loadPlan, memory: store, all: { send, loadPlan, store: store.store, ...overrides } };
}

function record(type: string, sundayDate: string, extra: Partial<WorshipPrepNotificationRecord>): WorshipPrepNotificationRecord {
  const at = kst('2027-01-30 11:00');
  return { id: 'n1', sundayDate, type, status: 'pending', threadId: 'community', messageId: null, attempts: 1, lastAttemptAt: at, sentAt: null, createdAt: at, updatedAt: at, ...extra };
}

const MISSION_D1 = { type: reminderType('캄보디아 선교', '2027-01-31', 'D-1'), sundayDate: '270131' };

describe('runPlanReminders', () => {
  test('sends to the community channel with @everyone allowed only for big D-1, and records it sent', async () => {
    const d = deps();
    const result = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: d.all });

    expect(d.send).toHaveBeenCalledWith('community', '@everyone 📅 내일 1/31(일)~2/5(금) 캄보디아 선교', { mentionEveryone: true });
    expect(result.counts).toMatchObject({ due: 1, sent: 1, failed: 0 });
    const saved = d.memory.records.get(`${MISSION_D1.sundayDate}|${MISSION_D1.type}`)!;
    expect(saved).toMatchObject({ status: 'sent', threadId: 'community', messageId: 'msg-1', attempts: 1 });
  });

  test('a small event, or a big event before D-1, sends with no mentions allowed', async () => {
    const d = deps();
    await runPlanReminders({ now: kst('2027-05-08 19:00'), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledWith('community', '📅 내일 5/9(일) 체육대회', { mentionEveryone: false });

    const early = deps();
    await runPlanReminders({ now: kst('2027-01-24 12:05'), dryRun: false, env: ENV, deps: early.all });
    expect(early.send).toHaveBeenCalledWith('community', expect.not.stringMatching(/@everyone/), { mentionEveryone: false });
  });

  test('the Discord request allows everyone only for big D-1, and title mentions stay defused', async () => {
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({ id: 'm' }), { status: 200 }));
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
    const sentAt = async (now: string) => {
      fetchWithTimeout.mockClear();
      await runPlanReminders({ now: kst(now), dryRun: false, env: ENV, deps: { loadPlan, store: memoryStore().store } });
      expect(fetchWithTimeout).toHaveBeenCalledOnce();
      return JSON.parse(fetchWithTimeout.mock.calls[0][1].body);
    };

    expect(await sentAt('2027-01-30 12:05')).toEqual({
      content: '@everyone 📅 내일 1/31(일)~2/5(금) 캄보디아 선교',
      allowed_mentions: { parse: ['everyone'] },
    });

    // A big D-1 whose title holds @everyone/@here: only the bot's prefix is live.
    const titled = await sentAt('2027-03-05 19:05');
    expect(titled.allowed_mentions).toEqual({ parse: ['everyone'] });
    expect(titled.content.match(/@everyone|@here/g)).toEqual(['@everyone']);
    expect(titled.content.startsWith('@everyone ')).toBe(true);

    // Big event before D-1, and a small event at D-1.
    for (const now of ['2027-01-24 12:05', '2027-05-08 19:05']) {
      const body = await sentAt(now);
      expect(body.allowed_mentions).toEqual({ parse: [] });
      expect(body.content).not.toMatch(/@everyone|@here|<@&/);
    }
  });

  test('already sent, or pending from a run minutes ago, is skipped', async () => {
    for (const status of ['sent', 'pending'] as const) {
      const memory = memoryStore([record(MISSION_D1.type, MISSION_D1.sundayDate, { status, lastAttemptAt: kst('2027-01-30 12:00') })]);
      const d = deps({}, memory);
      const result = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: d.all });
      expect(d.send).not.toHaveBeenCalled();
      expect(result.items[0].outcome).toBe(status === 'sent' ? 'already-sent' : 'pending');
    }
  });

  test('a failed send is recorded, retried next run, and given up after the max attempts', async () => {
    const memory = memoryStore();
    const failing = deps({ send: vi.fn(async () => { throw new DiscordHttpError('403 Missing Access', 403); }) }, memory);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const key = `${MISSION_D1.sundayDate}|${MISSION_D1.type}`;
    for (let attempt = 1; attempt <= REMINDER_MAX_ATTEMPTS; attempt += 1) {
      const result = await runPlanReminders({ now: kst(`2027-01-30 12:${String(attempt * 10).padStart(2, '0')}`), dryRun: false, env: ENV, deps: failing.all });
      expect(result.success).toBe(false);
      expect(result.items[0]).toMatchObject({ outcome: 'failed', attempts: attempt });
      expect(memory.records.get(key)).toMatchObject({ status: 'failed', attempts: attempt });
      expect(memory.records.get(key)?.lastAttemptAt).toEqual(kst(`2027-01-30 12:${String(attempt * 10).padStart(2, '0')}`));
    }

    const send = vi.fn(async () => ({ id: 'late' }));
    const result = await runPlanReminders({ now: kst('2027-01-30 13:00'), dryRun: false, env: ENV, deps: { ...failing.all, send } });
    expect(send).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({ outcome: 'max-attempts', attempts: REMINDER_MAX_ATTEMPTS });
  });

  test('a send that timed out stays pending as unknown-send, and the next run does not send it again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    // The real client over a fetch that times out: the error shape the cron actually sees.
    fetchWithTimeout.mockRejectedValue(new FetchTimeoutError('Send channel message', 10000, 1));
    const memory = memoryStore();
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
    const key = `${MISSION_D1.sundayDate}|${MISSION_D1.type}`;

    const first = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
    expect(first.success).toBe(false);
    expect(first.counts).toMatchObject({ failed: 0, unknown: 1 });
    expect(first.items[0]).toMatchObject({ outcome: 'unknown-send', attempts: 1 });
    expect(memory.records.get(key)?.status).toBe('pending');
    expect(memory.writes).toEqual(['insert']);

    fetchWithTimeout.mockClear();
    const second = await runPlanReminders({ now: kst('2027-01-30 12:35'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    expect(second.items[0].outcome).toBe('pending');
  });

  test('a dropped connection is unknown-send too; a 4xx or 5xx answer is failed and retried', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
    const key = `${MISSION_D1.sundayDate}|${MISSION_D1.type}`;

    const dropped = memoryStore();
    fetchWithTimeout.mockRejectedValueOnce(new Error('Send channel message failed: fetch failed', { cause: new TypeError('fetch failed') }));
    const lost = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: { loadPlan, store: dropped.store } });
    expect(lost.items[0].outcome).toBe('unknown-send');
    expect(dropped.records.get(key)?.status).toBe('pending');

    for (const status of [403, 500]) {
      const memory = memoryStore();
      fetchWithTimeout.mockResolvedValueOnce(new Response('nope', { status }));
      const first = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
      expect(first.items[0]).toMatchObject({ outcome: 'failed', attempts: 1 });
      expect(memory.records.get(key)?.status).toBe('failed');

      fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'm2' }), { status: 200 }));
      const retry = await runPlanReminders({ now: kst('2027-01-30 12:35'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
      expect(retry.items[0]).toMatchObject({ outcome: 'sent', attempts: 2, messageId: 'm2' });
    }
  });

  test('a pending row is never reclaimed, however old: it may already have gone out', async () => {
    const memory = memoryStore([record(MISSION_D1.type, MISSION_D1.sundayDate, { status: 'pending', lastAttemptAt: kst('2027-01-30 12:00') })]);
    const d = deps({}, memory);
    const result = await runPlanReminders({ now: kst('2027-01-30 13:00'), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).not.toHaveBeenCalled();
    expect(result.items[0].outcome).toBe('pending');
    expect(memory.writes).toEqual([]);
  });

  test('sent but not recorded stays pending and is not sent again next run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const markSent = vi.fn(async () => { throw new Error('turso down'); });
    const d = deps({ store: { ...memory.store, markSent } }, memory);

    const first = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledOnce();
    expect(first.success).toBe(false);
    expect(first.counts).toMatchObject({ sent: 0, unrecorded: 1, failed: 0 });
    expect(first.items[0]).toMatchObject({ outcome: 'sent-unrecorded', messageId: 'msg-1' });
    expect(memory.records.get(`${MISSION_D1.sundayDate}|${MISSION_D1.type}`)?.status).toBe('pending');

    const second = await runPlanReminders({ now: kst('2027-01-30 12:35'), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledOnce();
    expect(second.items[0].outcome).toBe('pending');
  });

  test('a failed send retries and succeeds within the window', async () => {
    const memory = memoryStore([record(MISSION_D1.type, MISSION_D1.sundayDate, { status: 'failed', attempts: 1 })]);
    const d = deps({}, memory);
    const result = await runPlanReminders({ now: kst('2027-01-30 12:30'), dryRun: false, env: ENV, deps: d.all });
    expect(result.items[0]).toMatchObject({ outcome: 'sent', attempts: 2 });
  });

  test('off without the sheet id or the channel id: nothing loaded, sent or written', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const env of [{ ...ENV, GOOGLE_PLAN_SHEET_ID: '' }, { ...ENV, DISCORD_COMMUNITY_CHANNEL_ID: undefined }]) {
      const d = deps();
      const result = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env, deps: d.all });
      expect(result).toMatchObject({ success: true, skipReason: 'missing-config', items: [] });
      expect(d.loadPlan).not.toHaveBeenCalled();
      expect(d.send).not.toHaveBeenCalled();
      expect(d.memory.writes).toEqual([]);
    }
  });

  test('off when the plan year cannot be told', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const undated = parsePlanSheet(sheet([{ id: 'u', 월: '1월', 구분: '활동', 제목: 'A', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00' }]));
    const d = deps({ loadPlan: async () => ({ ok: true, rows: undated }) });
    const result = await runPlanReminders({ now: kst('2027-01-02 20:00'), dryRun: false, env: ENV, deps: d.all });
    expect(result.skipReason).toBe('plan-year-unknown');
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.writes).toEqual([]);
  });

  test('a sheet read failure is reported in the result only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({ loadPlan: async () => ({ ok: false, error: new PlanReadError('read-failed', 'x') }) });
    const result = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: false, planError: 'read-failed', items: [] });
    expect(d.send).not.toHaveBeenCalled();
  });

  test('dry run lists what would go out without sending or writing', async () => {
    const d = deps();
    const result = await runPlanReminders({ now: kst('2027-01-30 12:05'), dryRun: true, env: ENV, deps: d.all });
    expect(result.items).toEqual([
      expect.objectContaining({ outcome: 'would-send', representativeId: 'r3', sourceRow: '30', sendAt: '2027-01-30 12:00', type: MISSION_D1.type, mention: true }),
    ]);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.writes).toEqual([]);
  });
});

test('vercel.json schedules the reminder cron every 30 minutes', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  expect(config.crons).toContainEqual({ path: '/api/cron/discord/send-plan-reminders', schedule: '*/30 * * * *' });
});
