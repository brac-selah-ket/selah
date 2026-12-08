import { readFileSync } from 'node:fs';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

import {
  OPS_MESSAGE_LIMIT,
  PLAN_OPS_SUNDAY_DATE,
  deliveryItems,
  orderItems,
  reminderLabels,
  sheetRowItems,
} from '@/lib/annual-plan/ops-alerts';
import { PlanReadError, parsePlanSheet, type PlanLoad } from '@/lib/annual-plan/plan';
import { reminderType } from '@/lib/annual-plan/reminders';
import { runPlanOpsAlerts, type OpsRunDeps } from '@/lib/annual-plan/send-ops-alerts';
import { PLAN_WEEKLY_BRIEF_TYPE } from '@/lib/annual-plan/weekly-brief';
import { DiscordHttpError } from '@/lib/discord-sync/discord-errors';
import {
  undeliveredNotificationFilter,
  type UndeliveredNotificationReader,
  type WorshipPrepNotificationRecord,
  type WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';
import { worshipPrepNotifications } from '@/lib/db/turso-schema';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));
const { FetchTimeoutError } = await vi.importActual<typeof import('@/lib/http/fetch-with-timeout')>('@/lib/http/fetch-with-timeout');

const HEADER = ['id', '월', '주차', '구분', '제목', '시작일', '종료일', '날짜정밀도', '비고', '메모', '원본행', '리마인드', '발송시각(KST)'];
type Row = Partial<Record<(typeof HEADER)[number], string>>;

function sheet(rows: Row[]): string[][] {
  return [HEADER, ...rows.map((row) => HEADER.map((name) => row[name] ?? ''))];
}

const BASE_ROWS: Row[] = [
  { id: 'a1', 월: '1월', 주차: '1주', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00' },
  // Two records from one source line, both with the unresolved time: one item.
  { id: 'a2', 월: '2월', 주차: '1주', 구분: '예배', 제목: '연합예배', 시작일: '2027-02-07', 원본행: '20', 리마인드: 'D-7, D-1', '발송시각(KST)': '2027-01-31 20:00, 확인 필요(저녁 집회 시간)' },
  { id: 'a3', 월: '2월', 주차: '1주', 구분: '활동', 제목: '연합예배', 시작일: '2027-02-07', 원본행: '20', 리마인드: 'D-7, D-1', '발송시각(KST)': '2027-01-31 20:00, 확인 필요(저녁 집회 시간)' },
  { id: 'a4', 월: '3월', 주차: '2주', 구분: '활동', 제목: '체육대회', 시작일: '2027-03-14', 원본행: '30', 리마인드: 'D-7, D-1', '발송시각(KST)': '2027-03-13 20:00' },
  { id: 'a5', 월: '4월', 주차: '1주', 구분: '활동', 제목: '봄 MT', 시작일: '2027-04-03', 원본행: '40', 리마인드: 'D-1', '발송시각(KST)': '4/2 저녁' },
  { id: 'a6', 월: '5월', 주차: '1주', 구분: '활동', 제목: '@everyone 소풍', 시작일: '2027-05-02', 원본행: '50', 비고: '확인 필요(장소)' },
  // Undated rows belong to the plan year.
  { id: 'a7', 월: '6월', 주차: '1주', 구분: '활동', 제목: '임원 수련회', 원본행: '60', 비고: '확인 필요 — 담당 010-1234-5678' },
  // Last year's December: outside the plan year, ignored.
  { id: 'a8', 월: '12월', 주차: '4주', 구분: '활동', 제목: '성탄 준비', 시작일: '2026-12-20', 원본행: '5', 비고: '확인 필요' },
];
const ROWS = parsePlanSheet(sheet(BASE_ROWS));
/** A plan with a year and nothing to report. */
const CLEAN = parsePlanSheet(sheet([BASE_ROWS[0]]));

const NOW = new Date('2027-01-10T00:00:00Z'); // 09:00 KST, the cron's time
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60 * 1000);
const D1_TYPE = reminderType('신입생환영회', '2027-01-03', 'D-1');

function notification(extra: Partial<WorshipPrepNotificationRecord>): WorshipPrepNotificationRecord {
  const at = minutesAgo(600);
  return { id: `n-${Math.random()}`, sundayDate: '270103', type: D1_TYPE, status: 'failed', threadId: 'community', messageId: null, attempts: 1, lastAttemptAt: at, sentAt: null, createdAt: at, updatedAt: at, ...extra };
}

// ---------------------------------------------------------------- pure

describe('sheet items', () => {
  test('unresolved times, unpaired or malformed times and 비고 확인 필요, in the plan year only', () => {
    const items = orderItems(sheetRowItems(ROWS, 2027));
    expect(items.map((item) => [item.kind, item.line])).toEqual([
      ['plan-malformed', '· 리마인드 2개와 발송시각 1개가 짝이 맞지 않아 보내지 않음: 「체육대회」'],
      ['plan-malformed', '· 발송시각 형식이 yyyy-mm-dd hh:mm가 아니라 보내지 않음: 「봄 MT」 D-1 — 4/2 저녁'],
      ['plan-unresolved-time', '· 발송시각 확인 필요: 「연합예배」 D-1 — 확인 필요(저녁 집회 시간)'],
      ['plan-note', '· 비고 확인 필요: 「@everyone 소풍」 — 확인 필요(장소)'],
      ['plan-note', '· 비고 확인 필요: 「임원 수련회」 — (개인정보로 보이는 내용이라 생략)'],
    ]);
    expect(items.every((item) => item.sundayDate === PLAN_OPS_SUNDAY_DATE)).toBe(true);
    expect(items.every((item) => /^plan_ops:[0-9a-f]{16}$/.test(item.type))).toBe(true);
  });

  test('the type is the same every day and changes when the problem does', () => {
    const first = sheetRowItems(ROWS, 2027).map((item) => item.type);
    expect(sheetRowItems(parsePlanSheet(sheet(BASE_ROWS)), 2027).map((item) => item.type)).toEqual(first);

    const edited = parsePlanSheet(sheet(BASE_ROWS.map((row) => (row.id === 'a6' ? { ...row, 비고: '확인 필요(시간)' } : row))));
    const changed = sheetRowItems(edited, 2027).find((item) => item.kind === 'plan-note' && item.line.includes('소풍'))!;
    expect(first).not.toContain(changed.type);
  });
});

describe('delivery items', () => {
  test('a failed reminder is named from the sheet, a stale pending brief says it may be out', () => {
    const items = deliveryItems(
      [notification({}), notification({ type: PLAN_WEEKLY_BRIEF_TYPE, sundayDate: '270117', status: 'pending' })],
      reminderLabels(ROWS),
    );
    expect(items.map((item) => [item.kind, item.sundayDate, item.line])).toEqual([
      ['delivery-failed', '270103', '· 발송 실패: 리마인드 「신입생환영회」 D-1 (기준 주일 1/3(일)), 시도 1회'],
      ['delivery-unknown', '270117', '· 발송 여부 불확실(1시간 넘게 결과 기록 없음): 주간 브리핑 (1/17(일) 주일 주). 채널을 확인해 주세요'],
    ]);
  });

  test('a reminder the sheet no longer has is named by its type', () => {
    const [item] = deliveryItems([notification({ type: 'plan_reminder:0123456789abcdef' })], new Map());
    expect(item.line).toBe('· 발송 실패: 리마인드 plan_reminder:0123456789abcdef (기준 주일 1/3(일)), 시도 1회');
  });
});

// ---------------------------------------------------------------- SQL

describe('undeliveredNotificationFilter on SQLite', () => {
  const client = createClient({ url: ':memory:' });
  const db = drizzle(client);
  const iso = (date: Date) => date.toISOString();

  beforeAll(async () => {
    await client.execute(`CREATE TABLE worship_prep_notifications (
      id text PRIMARY KEY, sunday_date text NOT NULL, type text NOT NULL, status text NOT NULL,
      thread_id text, message_id text, attempts integer NOT NULL DEFAULT 0, last_attempt_at text,
      sent_at text, created_at text NOT NULL, updated_at text NOT NULL)`);
    const rows: Array<[string, string, string, string | null]> = [
      ['reminder-failed', 'plan_reminder:aaaa', 'failed', iso(minutesAgo(5))],
      ['reminder-pending-59', 'plan_reminder:bbbb', 'pending', iso(minutesAgo(59))],
      ['reminder-pending-61', 'plan_reminder:cccc', 'pending', iso(minutesAgo(61))],
      ['reminder-pending-null', 'plan_reminder:dddd', 'pending', null],
      ['reminder-sent', 'plan_reminder:eeee', 'sent', iso(minutesAgo(600))],
      ['brief-pending-61', PLAN_WEEKLY_BRIEF_TYPE, 'pending', iso(minutesAgo(61))],
      ['ppt-failed', 'ppt_ready', 'failed', iso(minutesAgo(600))],
      ['ops-failed', 'plan_ops:ffff', 'failed', iso(minutesAgo(600))],
    ];
    for (const [id, type, status, at] of rows) {
      await client.execute({
        sql: 'INSERT INTO worship_prep_notifications (id, sunday_date, type, status, attempts, last_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
        args: [id, '270103', type, status, at, iso(NOW), iso(NOW)],
      });
    }
  });

  test('failed rows and pending rows over an hour old, of reminders and the brief only', async () => {
    const where = undeliveredNotificationFilter({ typePrefix: 'plan_reminder:', types: [PLAN_WEEKLY_BRIEF_TYPE], staleBefore: minutesAgo(60) });
    const rows = await db.select({ id: worshipPrepNotifications.id }).from(worshipPrepNotifications).where(where);
    expect(rows.map((row) => row.id).sort()).toEqual(['brief-pending-61', 'reminder-failed', 'reminder-pending-61', 'reminder-pending-null']);
  });

  test('the cutoff is bound as ISO text, never compared with the space-separated datetime() format', async () => {
    const query = db.select().from(worshipPrepNotifications)
      .where(undeliveredNotificationFilter({ typePrefix: 'plan_reminder:', types: [], staleBefore: minutesAgo(60) }))
      .toSQL();
    expect(query.params).toContain('2027-01-09T23:00:00.000Z');
    expect(query.sql).not.toMatch(/datetime\(/i);

    // Why: a 61-minute-old ISO row is not "<" SQLite's own format for an hour ago, so that comparison would miss it.
    const mixed = await client.execute({ sql: "SELECT ? < datetime(?, '-1 hour') AS stale", args: [iso(minutesAgo(61)), iso(NOW)] });
    expect(mixed.rows[0].stale).toBe(0);
  });
});

// ---------------------------------------------------------------- runner

type Store = WorshipPrepNotificationStateStore & UndeliveredNotificationReader;

function memoryStore(initial: WorshipPrepNotificationRecord[] = []) {
  const records = new Map(initial.map((record) => [`${record.sundayDate}|${record.type}`, { ...record }]));
  const writes: string[] = [];
  const byId = (id: string) => [...records.values()].find((entry) => entry.id === id)!;
  const store: Store = {
    async listUndelivered({ typePrefix, types, staleBefore }) {
      return [...records.values()]
        .filter((record) => record.type.startsWith(typePrefix) || types.includes(record.type))
        .filter((record) => record.status === 'failed' || (record.status === 'pending' && (!record.lastAttemptAt || record.lastAttemptAt < staleBefore)))
        .map((record) => ({ ...record }));
    },
    async get(sundayDate, type) {
      const record = records.get(`${sundayDate}|${type}`);
      return record ? { ...record } : null;
    },
    async insertPending(record) {
      writes.push(`insert ${record.type}`);
      const key = `${record.sundayDate}|${record.type}`;
      if (records.has(key)) return null;
      records.set(key, { ...record });
      return { ...record };
    },
    async claimExisting(existing, input) {
      writes.push(`claim ${existing.type}`);
      const record = byId(existing.id);
      const stale = record.status === 'pending' && (!record.lastAttemptAt || record.lastAttemptAt <= input.staleCutoff);
      if (record.status !== 'failed' && !stale) return null;
      Object.assign(record, { status: 'pending', threadId: input.threadId, attempts: input.attempts, lastAttemptAt: input.now });
      return { ...record };
    },
    async markSent(claim, messageId, now) {
      writes.push('sent');
      Object.assign(byId(claim.id), { status: 'sent', messageId, sentAt: now });
    },
    async markFailed(claim) {
      writes.push('failed');
      byId(claim.id).status = 'failed';
    },
  };
  const opsRows = () => [...records.values()].filter((record) => record.type.startsWith('plan_ops:'));
  return { store, records, writes, opsRows };
}

const ENV = { GOOGLE_PLAN_SHEET_ID: 'sheet', DISCORD_STAFF_CHANNEL_ID: 'staff' };

function deps(overrides: Partial<OpsRunDeps> = {}, memory = memoryStore(), rows = ROWS) {
  const send = vi.fn<OpsRunDeps['send']>(async () => ({ id: 'msg-1' }));
  const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows }));
  return { send, loadPlan, memory, all: { send, loadPlan, store: memory.store, ...overrides } };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fetchWithTimeout.mockReset();
});

describe('runPlanOpsAlerts', () => {
  test('sends every new item to #임원 in one message, records each sent, and never tells it again', async () => {
    const memory = memoryStore([
      notification({}),
      notification({ type: PLAN_WEEKLY_BRIEF_TYPE, sundayDate: '270117', status: 'pending', lastAttemptAt: minutesAgo(61) }),
    ]);
    const d = deps({}, memory);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });

    expect(d.send).toHaveBeenCalledOnce();
    const [channel, text] = d.send.mock.calls[0];
    expect(channel).toBe('staff');
    expect(text.split('\n')).toEqual([
      '🛠️ 연간계획 운영 알림 1/10(일)',
      '· 발송 실패: 리마인드 「신입생환영회」 D-1 (기준 주일 1/3(일)), 시도 1회',
      '· 발송 여부 불확실(1시간 넘게 결과 기록 없음): 주간 브리핑 (1/17(일) 주일 주). 채널을 확인해 주세요',
      '· 리마인드 2개와 발송시각 1개가 짝이 맞지 않아 보내지 않음: 「체육대회」',
      '· 발송시각 형식이 yyyy-mm-dd hh:mm가 아니라 보내지 않음: 「봄 MT」 D-1 — 4/2 저녁',
      '· 발송시각 확인 필요: 「연합예배」 D-1 — 확인 필요(저녁 집회 시간)',
      '· 비고 확인 필요: 「@​everyone 소풍」 — 확인 필요(장소)',
      '· 비고 확인 필요: 「임원 수련회」 — (개인정보로 보이는 내용이라 생략)',
    ]);
    expect(result).toMatchObject({ success: true, outcome: 'sent', messageId: 'msg-1', counts: { found: 7, alreadySent: 0, new: 7, included: 7, truncated: 0 } });
    expect(memory.opsRows()).toHaveLength(7);
    expect(memory.opsRows().every((row) => row.status === 'sent' && row.messageId === 'msg-1' && row.threadId === 'staff')).toBe(true);
    // The rows it reports on are only read.
    expect(memory.records.get(`270103|${D1_TYPE}`)?.status).toBe('failed');

    memory.writes.length = 0;
    const tomorrow = await runPlanOpsAlerts({ now: new Date(NOW.getTime() + 86400000), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledOnce();
    expect(tomorrow).toMatchObject({ success: true, outcome: 'nothing-new', counts: { found: 7, alreadySent: 7, new: 0 } });
    expect(memory.writes).toEqual([]);
  });

  test('a new item among sent ones is told alone', async () => {
    const memory = memoryStore();
    const d = deps({}, memory);
    await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });

    memory.records.set('x', notification({ id: 'late', type: reminderType('체육대회', '2027-03-14', 'D-1'), sundayDate: '270314' }));
    await runPlanOpsAlerts({ now: new Date(NOW.getTime() + 86400000), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledTimes(2);
    expect(d.send.mock.calls[1][1].split('\n').slice(1)).toEqual(['· 발송 실패: 리마인드 「체육대회」 D-1 (기준 주일 3/14(일)), 시도 1회']);
  });

  test('nothing new: nothing sent and nothing written', async () => {
    const d = deps({}, memoryStore(), CLEAN);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: true, outcome: 'nothing-new', text: null, counts: { found: 0 } });
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.writes).toEqual([]);
  });

  test('pending rows count from just over an hour: 59 minutes is not reported, 61 is', async () => {
    const memory = memoryStore([
      notification({ id: 'p59', status: 'pending', lastAttemptAt: minutesAgo(59) }),
      notification({ id: 'p61', type: PLAN_WEEKLY_BRIEF_TYPE, sundayDate: '270117', status: 'pending', lastAttemptAt: minutesAgo(61) }),
    ]);
    const d = deps({}, memory, CLEAN);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: true, env: ENV, deps: d.all });
    expect(result.text!.split('\n').slice(1)).toEqual(['· 발송 여부 불확실(1시간 넘게 결과 기록 없음): 주간 브리핑 (1/17(일) 주일 주). 채널을 확인해 주세요']);
  });

  test('a sheet read failure is itself the item, and the delivery alerts still go out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const kind of ['bad-header', 'read-failed'] as const) {
      const d = deps({ loadPlan: async () => ({ ok: false, error: new PlanReadError(kind, 'x') }) }, memoryStore([notification({})]));
      const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
      expect(result).toMatchObject({ success: true, outcome: 'sent', planError: kind, counts: { new: 2 } });
      expect(d.send.mock.calls[0][1]).toMatch(/· 연간계획 시트를 읽지 못함: .*예배 스레드에는 ⚠️가 달려요/);
      expect(d.memory.opsRows().every((row) => row.sundayDate === '270103' || row.sundayDate === PLAN_OPS_SUNDAY_DATE)).toBe(true);
    }
  });

  test('an unknown plan year is an item, and no row is checked without it', async () => {
    const undated = parsePlanSheet(sheet([{ id: 'u', 월: '1월', 주차: '1주', 구분: '활동', 제목: 'A', 비고: '확인 필요' }]));
    const d = deps({}, memoryStore(), undated);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ planYear: null, counts: { new: 1 } });
    expect(d.send.mock.calls[0][1].split('\n')[1]).toMatch(/^· 연간계획 연도를 정하지 못함/);
  });

  test('over 2000 characters, the rest is counted, left unclaimed, and told the next day', async () => {
    const many = Array.from({ length: 40 }, (_, index): Row => ({
      id: `m${index}`, 월: '7월', 주차: '1주', 구분: '활동', 제목: `행사 ${index} ${'가'.repeat(60)}`, 시작일: '2027-07-04', 원본행: String(100 + index), 비고: '확인 필요',
    }));
    const memory = memoryStore();
    const d = deps({}, memory, parsePlanSheet(sheet(many)));

    const first = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
    const text = d.send.mock.calls[0][1];
    expect(text.length).toBeLessThanOrEqual(OPS_MESSAGE_LIMIT);
    const { included, truncated } = first.counts;
    expect(truncated).toBeGreaterThan(0);
    expect(included + truncated).toBe(40);
    expect(text.endsWith(`\n…외 ${truncated}건`)).toBe(true);
    expect(memory.opsRows()).toHaveLength(included);

    const second = await runPlanOpsAlerts({ now: new Date(NOW.getTime() + 86400000), dryRun: false, env: ENV, deps: d.all });
    expect(second.counts).toMatchObject({ alreadySent: included, new: truncated, included: truncated, truncated: 0 });
    expect(memory.opsRows()).toHaveLength(40);
  });

  test('a failed send leaves every item failed, and the next day sends them again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore([notification({})]);
    const failing = deps({ send: vi.fn(async () => { throw new DiscordHttpError('403 Missing Access', 403); }) }, memory, CLEAN);
    const first = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: failing.all });
    expect(first).toMatchObject({ success: false, outcome: 'failed', error: '403 Missing Access' });
    expect(memory.opsRows().map((row) => row.status)).toEqual(['failed']);

    const retry = deps({}, memory, CLEAN);
    const second = await runPlanOpsAlerts({ now: new Date(NOW.getTime() + 86400000), dryRun: false, env: ENV, deps: retry.all });
    expect(second).toMatchObject({ success: true, outcome: 'sent' });
    expect(memory.opsRows()).toMatchObject([{ status: 'sent', attempts: 2 }]);
  });

  test('a timeout is retried too: a duplicate ops alert is harmless', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore([notification({})]);
    const d = deps({ send: vi.fn(async () => { throw new FetchTimeoutError('Send channel message', 10000, 1); }) }, memory, CLEAN);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
    expect(result.outcome).toBe('failed');
    expect(memory.opsRows().map((row) => row.status)).toEqual(['failed']);
  });

  test('goes out through Discord with no mentions allowed and @everyone defused', async () => {
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({ id: 'm' }), { status: 200 }));
    const memory = memoryStore();
    await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: { loadPlan: async () => ({ ok: true, rows: ROWS }), store: memory.store } });

    expect(fetchWithTimeout).toHaveBeenCalledOnce();
    expect(fetchWithTimeout.mock.calls[0][0]).toMatch(/\/channels\/staff\/messages$/);
    const body = JSON.parse(fetchWithTimeout.mock.calls[0][1].body);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).not.toMatch(/@everyone|@here|<@&/);
    expect(body.content).not.toMatch(/010-1234-5678/);
  });

  test('off without DISCORD_STAFF_CHANNEL_ID: nothing read, sent or written', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const memory = memoryStore([notification({})]);
    const listUndelivered = vi.fn(memory.store.listUndelivered);
    const d = deps({ store: { ...memory.store, listUndelivered } }, memory);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: { GOOGLE_PLAN_SHEET_ID: 'sheet', DISCORD_STAFF_CHANNEL_ID: ' ' }, deps: d.all });
    expect(result).toMatchObject({ success: true, skipReason: 'missing-config', outcome: null });
    expect(d.loadPlan).not.toHaveBeenCalled();
    expect(listUndelivered).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  test('without GOOGLE_PLAN_SHEET_ID only the sheet items are skipped', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const d = deps({}, memoryStore([notification({})]));
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: { DISCORD_STAFF_CHANNEL_ID: 'staff' }, deps: d.all });
    expect(d.loadPlan).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, sheetSkipped: true, outcome: 'sent', counts: { new: 1 } });
    // No sheet, so the reminder is named by its type.
    expect(d.send.mock.calls[0][1].split('\n')[1]).toBe(`· 발송 실패: 리마인드 ${D1_TYPE} (기준 주일 1/3(일)), 시도 1회`);
  });

  test('dry run returns the text, the new count and the types, and neither sends nor writes', async () => {
    const d = deps({}, memoryStore([notification({})]));
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: true, env: ENV, deps: d.all });
    expect(result).toMatchObject({ dryRun: true, outcome: 'would-send', counts: { new: 6, included: 6 } });
    expect(result.types).toHaveLength(6);
    expect(result.text).toMatch(/^🛠️ 연간계획 운영 알림/);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.writes).toEqual([]);
  });

  test('a DB read failure fails the run without sending', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const d = deps({ store: { ...memory.store, listUndelivered: async () => { throw new Error('turso down'); } } }, memory);
    const result = await runPlanOpsAlerts({ now: NOW, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: false, error: 'turso down' });
    expect(d.send).not.toHaveBeenCalled();
  });
});

test('vercel.json schedules the ops alert daily at 09:00 KST', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  expect(config.crons).toContainEqual({ path: '/api/cron/discord/send-plan-ops-alerts', schedule: '0 0 * * *' });
});
