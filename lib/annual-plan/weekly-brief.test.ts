import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { PlanReadError, parsePlanSheet, planWeekOf, type PlanLoad } from '@/lib/annual-plan/plan';
import { runPlanWeeklyBrief, type BriefRunDeps } from '@/lib/annual-plan/send-weekly-brief';
import { DiscordHttpError } from '@/lib/discord-sync/discord-errors';
import { BRIEF_MESSAGE_LIMIT, PLAN_WEEKLY_BRIEF_TYPE, briefWeekFor, fitMessage, renderWeeklyBrief } from '@/lib/annual-plan/weekly-brief';
import type {
  WorshipPrepNotificationRecord,
  WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));
const { FetchTimeoutError } = await vi.importActual<typeof import('@/lib/http/fetch-with-timeout')>('@/lib/http/fetch-with-timeout');

const HEADER = ['id', '월', '주차', '구분', '제목', '시작일', '종료일', '날짜정밀도', '비고', '메모', '원본행', '리마인드', '발송시각(KST)'];

type Row = Partial<Record<(typeof HEADER)[number], string>>;

function sheet(rows: Row[]): string[][] {
  return [HEADER, ...rows.map((row) => HEADER.map((name) => row[name] ?? ''))];
}

const BASE_ROWS: Row[] = [
  { id: 'r1', 월: '1월', 주차: '1주', 구분: '예배', 제목: '마 16:13-19\n“예수, 그리스도 하나님의 아들”', 시작일: '2027-01-03', 원본행: '12' },
  { id: 'r2', 월: '1월', 주차: '1주', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00' },
  // The same source line split into two records with the same title and date.
  { id: 'r3', 월: '1월', 주차: '1주', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12' },
  // No reminder at all: still in the brief.
  { id: 'r4', 월: '1월', 주차: '1주', 구분: '활동', 제목: '상반기 전화심방 시작', 시작일: '2027-01-01', 종료일: '2027-02-28', 날짜정밀도: 'range', 원본행: '13' },
  { id: 'r5', 월: '1월', 주차: '1주', 구분: '활동', 제목: '@everyone 겨울 MT', 시작일: '2027-01-02', 비고: '확인 필요(장소)', 원본행: '14' },
  { id: 'r6', 월: '1월', 주차: '1주', 구분: '메모', 제목: '광고 준비', 메모: '새가족 안내 포함', 원본행: '15' },
  { id: 'r7', 월: '1월', 주차: '1주', 구분: '활동', 제목: '새가족 명단 정리', 시작일: '2027-01-03', 원본행: '16' },
  { id: 'r8', 월: '1월', 주차: '5주', 구분: '예배', 제목: '청년예배 없음 (연합예배)', 시작일: '2027-01-31', 원본행: '30' },
  { id: 'r9', 월: '1월', 주차: '5주', 구분: '활동', 제목: '캄보디아 선교', 시작일: '2027-01-31', 종료일: '2027-02-05', 날짜정밀도: 'range', 원본행: '31' },
  { id: 'r10', 월: '3월', 주차: '1주', 구분: '활동', 제목: '대면심방', 시작일: '2027-03-01', 종료일: '2027-05-31', 날짜정밀도: 'month', 원본행: '40' },
  { id: 'r11', 월: '12월', 주차: '4주', 구분: '활동', 제목: '성탄 행사', 시작일: '2027-12-25', 원본행: '90' },
];

const ROWS = parsePlanSheet(sheet(BASE_ROWS));

/** Saturday 20:00 KST, when the cron runs. */
const SAT_2026_12_26 = new Date('2026-12-26T11:00:00Z');

function briefFor(sunday: string, rows = ROWS) {
  return renderWeeklyBrief(rows, planWeekOf(sunday));
}

describe('briefWeekFor', () => {
  test('the Saturday 20:00 KST (11:00 UTC) run targets the coming Monday–Sunday', () => {
    expect(briefWeekFor(SAT_2026_12_26)).toMatchObject({ monday: '2026-12-28', sunday: '2027-01-03' });
    expect(briefWeekFor(new Date('2026-12-26T10:59:00Z'))).toMatchObject({ monday: '2026-12-28', sunday: '2027-01-03' });
  });

  test('goes by the KST calendar: Monday 00:00 KST is still Sunday in UTC', () => {
    expect(briefWeekFor(new Date('2027-01-03T14:59:00Z'))).toMatchObject({ monday: '2027-01-04', sunday: '2027-01-10' });
    expect(briefWeekFor(new Date('2027-01-03T15:00:00Z'))).toMatchObject({ monday: '2027-01-11', sunday: '2027-01-17' });
  });
});

describe('renderWeeklyBrief', () => {
  test('lists the service and every entry in the week, reminder or not, once each', () => {
    const brief = briefFor('2027-01-03');
    expect(brief.text).toBe(
      [
        '📅 다음 주 일정 (12/28 ~ 1/3)',
        '· 주일 예배: 마 16:13-19 「예수, 그리스도 하나님의 아들」',
        '· 1/1~2/28 상반기 전화심방 시작',
        '· 1/2(토) @​everyone 겨울 MT (확인 필요)',
        '· 1/3(일) 신입생환영회',
        '· 1/3(일) (개인정보로 보이는 내용이라 생략)',
        '· 메모: 광고 준비 / 새가족 안내 포함',
      ].join('\n'),
    );
    expect(brief.items.find((item) => item.line.includes('신입생환영회'))?.rowIds).toEqual(['r2', 'r3']);
  });

  test('rows without a title, or memos sharing a title, are never merged away', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'm1', 월: '1월', 주차: '1주', 구분: '메모', 메모: '찬양팀 일정 확인' },
        { id: 'm2', 월: '1월', 주차: '1주', 구분: '메모', 메모: '광고 촬영 준비' },
        { id: 'n1', 월: '1월', 주차: '1주', 구분: '활동', 비고: '장소 미정 확인 필요' },
        { id: 'm3', 월: '1월', 주차: '1주', 구분: '메모', 제목: '광고', 메모: 'A안' },
        { id: 'm4', 월: '1월', 주차: '1주', 구분: '메모', 제목: '광고', 메모: 'B안' },
      ]),
    );
    const { items, text } = briefFor('2027-01-03', [...ROWS.filter((row) => row.id === 'r1'), ...rows]);
    expect(text!.split('\n').slice(2)).toEqual([
      '· 메모: 찬양팀 일정 확인',
      '· 메모: 광고 촬영 준비',
      '· 메모: 광고 / A안',
      '· 메모: 광고 / B안',
      '· 장소 미정 확인 필요 (확인 필요)',
    ]);
    expect(items.map((item) => item.rowIds)).toEqual([['r1'], ['m1'], ['m2'], ['m3'], ['m4'], ['n1']]);
  });

  test('A: a service and its activity copy from one source line are one line, the service\'s', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'w', 월: '1월', 주차: '1주', 구분: '예배', 제목: '성찬예배', 시작일: '2027-01-03', 원본행: '20' },
        { id: 'a', 월: '1월', 주차: '1주', 구분: '활동', 제목: '성찬예배', 시작일: '2027-01-03', 원본행: '20', 리마인드: 'D-1', '발송시각(KST)': '2027-01-02 20:00' },
      ]),
    );
    const brief = briefFor('2027-01-03', rows);
    expect(brief.text!.split('\n').slice(1)).toEqual(['· 주일 예배: 성찬예배']);
    expect(brief.items.map((item) => item.rowIds)).toEqual([['w', 'a']]);
  });

  test('B: copies where only one has a 비고 are one line marked (확인 필요)', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'a', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12' },
        { id: 'b', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 원본행: '12', 비고: '확인 필요(장소)' },
      ]),
    );
    expect(briefFor('2027-01-03', rows).text!.split('\n').slice(1)).toEqual(['· 1/3(일) 신입생환영회 (확인 필요)']);
  });

  test('C: without 원본행, rows rendering exactly the same line are one line', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'a', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03' },
        { id: 'b', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03' },
        { id: 'c', 구분: '활동', 제목: '신입생환영회', 시작일: '2027-01-03', 비고: '확인 필요' },
      ]),
    );
    expect(briefFor('2027-01-03', rows).items.map((item) => item.rowIds)).toEqual([['a', 'b'], ['c']]);
  });

  test('the same title from another source line, or on other dates, stays separate', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'a', 구분: '활동', 제목: '체육대회', 시작일: '2027-01-02', 원본행: '20' },
        { id: 'b', 구분: '활동', 제목: '체육대회', 시작일: '2027-01-02', 원본행: '21' },
        { id: 'c', 구분: '활동', 제목: '체육대회', 시작일: '2027-01-03', 원본행: '20' },
      ]),
    );
    expect(briefFor('2027-01-03', rows).items.map((item) => item.rowIds)).toEqual([['a'], ['b'], ['c']]);
  });

  test('two memos under one title from one source line stay two lines', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'm3', 월: '1월', 주차: '1주', 구분: '메모', 제목: '광고', 메모: 'A안', 원본행: '60' },
        { id: 'm4', 월: '1월', 주차: '1주', 구분: '메모', 제목: '광고', 메모: 'B안', 원본행: '60' },
      ]),
    );
    expect(briefFor('2027-01-03', rows).text!.split('\n').slice(1)).toEqual(['· 메모: 광고 / A안', '· 메모: 광고 / B안']);
  });

  test('untitled copies from one source line merge; without 원본행 they never do', () => {
    const rows = parsePlanSheet(
      sheet([
        { id: 'm1', 월: '1월', 주차: '1주', 구분: '메모', 메모: '찬양팀 일정 확인', 원본행: '50' },
        { id: 'm2', 월: '1월', 주차: '1주', 구분: '메모', 메모: '찬양팀 일정 확인', 원본행: '50' },
        { id: 'm3', 월: '1월', 주차: '1주', 구분: '메모', 메모: '찬양팀 일정 확인' },
        { id: 'm4', 월: '1월', 주차: '1주', 구분: '메모', 메모: '찬양팀 일정 확인' },
      ]),
    );
    expect(briefFor('2027-01-03', rows).items.map((item) => item.rowIds)).toEqual([['m1', 'm2'], ['m3'], ['m4']]);
  });

  test('a long line is cut without splitting an emoji', () => {
    const rows = parsePlanSheet(sheet([{ id: 'e', 구분: '활동', 제목: `${'가'.repeat(289)}🎉🎉`, 시작일: '2027-01-02' }]));
    const line = briefFor('2027-01-03', rows).items[0].line;
    expect(line.length).toBeLessThanOrEqual(300);
    expect(line.endsWith('가…')).toBe(true);
  });

  test('a service without a sermon is written as it is', () => {
    expect(briefFor('2027-01-31').text).toContain('· 주일 예배: 청년예배 없음 (연합예배)');
  });

  test('an event spanning two weeks shows in both', () => {
    expect(briefFor('2027-01-31').text).toContain('· 1/31~2/5 캄보디아 선교');
    expect(briefFor('2027-02-07').text).toContain('· 1/31~2/5 캄보디아 선교');
    expect(briefFor('2027-02-14').text ?? '').not.toContain('캄보디아 선교');
  });

  test('a month-precision entry shows only in the week it starts', () => {
    expect(briefFor('2027-03-07').text).toContain('· 3월~5월 대면심방');
    expect(briefFor('2027-03-14').text).toBeNull();
    expect(briefFor('2027-04-04').text).toBeNull();
  });

  test('an empty week renders nothing', () => {
    expect(briefFor('2027-06-06')).toMatchObject({ items: [], text: null });
  });

  test('a long week is cut to the limit with a count of the rest', () => {
    const many = parsePlanSheet(
      sheet(Array.from({ length: 80 }, (_, i) => ({ id: `x${i}`, 구분: '활동', 제목: `행사 ${'가'.repeat(30)} ${i}`, 시작일: '2027-06-02' }))),
    );
    const { items, text } = briefFor('2027-06-06', many);
    expect(text!.length).toBeLessThanOrEqual(BRIEF_MESSAGE_LIMIT);
    const lines = text!.split('\n');
    const rest = Number(lines.at(-1)!.match(/^…외 (\d+)건$/)![1]);
    expect(lines.length - 2 + rest).toBe(items.length);
    expect(fitMessage('h', ['a', 'b'], 100)).toBe('h\na\nb');
    expect(fitMessage('h', ['aaaa', 'bbbb'], 6)).toBe('h\n…외 2건');
  });
});

// ---------------------------------------------------------------- runner

function memoryStore(initial: WorshipPrepNotificationRecord[] = []) {
  const records = new Map(initial.map((record) => [`${record.sundayDate}|${record.type}`, { ...record }]));
  const writes: string[] = [];
  const reads: string[] = [];
  const store: WorshipPrepNotificationStateStore = {
    async get(sundayDate, type) {
      reads.push(`${sundayDate}|${type}`);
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
  return { store, records, writes, reads };
}

const ENV = { GOOGLE_PLAN_SHEET_ID: 'sheet', DISCORD_COMMUNITY_CHANNEL_ID: 'community' };
const KEY = `270103|${PLAN_WEEKLY_BRIEF_TYPE}`;

function deps(overrides: Partial<BriefRunDeps> = {}, store = memoryStore()) {
  const send = vi.fn(async () => ({ id: 'msg-1' }));
  const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
  return { send, loadPlan, memory: store, all: { send, loadPlan, store: store.store, ...overrides } };
}

function record(extra: Partial<WorshipPrepNotificationRecord>): WorshipPrepNotificationRecord {
  const at = new Date('2026-12-19T11:00:00Z');
  return { id: 'n1', sundayDate: '270103', type: PLAN_WEEKLY_BRIEF_TYPE, status: 'pending', threadId: 'community', messageId: null, attempts: 1, lastAttemptAt: at, sentAt: null, createdAt: at, updatedAt: at, ...extra };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fetchWithTimeout.mockReset();
});

describe('runPlanWeeklyBrief', () => {
  test('sends one message to the community channel and records it under the week Sunday', async () => {
    const d = deps();
    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });

    expect(d.send).toHaveBeenCalledOnce();
    expect(d.send).toHaveBeenCalledWith('community', expect.stringMatching(/^📅 다음 주 일정 \(12\/28 ~ 1\/3\)\n/));
    expect(result).toMatchObject({ success: true, outcome: 'sent', messageId: 'msg-1', sundayDate: '270103', type: 'plan_weekly_brief', itemCount: 6 });
    expect(d.memory.records.get(KEY)).toMatchObject({ status: 'sent', threadId: 'community', messageId: 'msg-1', attempts: 1 });
  });

  test('goes out with no mentions allowed and @everyone defused', async () => {
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({ id: 'm' }), { status: 200 }));
    const memory = memoryStore();
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));

    await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });

    const body = JSON.parse(fetchWithTimeout.mock.calls[0][1].body);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).not.toMatch(/@everyone|@here|<@&/);
  });

  test('already sent, or pending however old, is not sent again', async () => {
    for (const status of ['sent', 'pending'] as const) {
      const memory = memoryStore([record({ status })]);
      const d = deps({}, memory);
      const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
      expect(d.send).not.toHaveBeenCalled();
      expect(result.outcome).toBe(status === 'sent' ? 'already-sent' : 'pending');
      expect(result.success).toBe(true);
      expect(memory.writes).toEqual([]);
    }
  });

  test('sent but not recorded stays pending and is not sent again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const markSent = vi.fn(async () => { throw new Error('turso down'); });
    const d = deps({ store: { ...memory.store, markSent } }, memory);

    const first = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
    expect(first).toMatchObject({ success: false, outcome: 'sent-unrecorded', messageId: 'msg-1' });
    expect(memory.records.get(KEY)?.status).toBe('pending');

    const second = await runPlanWeeklyBrief({ now: new Date('2026-12-26T12:00:00Z'), dryRun: false, env: ENV, deps: d.all });
    expect(d.send).toHaveBeenCalledOnce();
    expect(second.outcome).toBe('pending');
  });

  test('a failed send is recorded failed, and a manual rerun sends it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const failing = deps({ send: vi.fn(async () => { throw new DiscordHttpError('403 Missing Access', 403); }) }, memory);

    const first = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: failing.all });
    expect(first).toMatchObject({ success: false, outcome: 'failed', attempts: 1, error: '403 Missing Access' });
    expect(memory.records.get(KEY)).toMatchObject({ status: 'failed', attempts: 1 });

    const retry = deps({}, memory);
    const second = await runPlanWeeklyBrief({ now: new Date('2026-12-26T13:00:00Z'), dryRun: false, env: ENV, deps: retry.all });
    expect(second).toMatchObject({ success: true, outcome: 'sent', attempts: 2 });
  });

  test('a failed send whose failure cannot be recorded says so, and the row stays pending', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const markFailed = vi.fn(async () => { throw new Error('turso down'); });
    const d = deps({ send: vi.fn(async () => { throw new DiscordHttpError('500', 500); }), store: { ...memory.store, markFailed } }, memory);

    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: false, outcome: 'failed-unrecorded', attempts: 1, error: '500; turso down' });
    expect(memory.records.get(KEY)?.status).toBe('pending');
  });

  test('a send that timed out stays pending as unknown-send, and a rerun does not send it again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    fetchWithTimeout.mockRejectedValue(new FetchTimeoutError('Send channel message', 10000, 1));
    const memory = memoryStore();
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));

    const first = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
    expect(first).toMatchObject({ success: false, outcome: 'unknown-send', attempts: 1 });
    expect(memory.records.get(KEY)?.status).toBe('pending');
    expect(memory.writes).toEqual(['insert']);

    fetchWithTimeout.mockClear();
    const second = await runPlanWeeklyBrief({ now: new Date('2026-12-26T13:00:00Z'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    expect(second.outcome).toBe('pending');
  });

  test('a 4xx or 5xx answer from Discord is failed, and a rerun sends it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
    const loadPlan = vi.fn(async (): Promise<PlanLoad> => ({ ok: true, rows: ROWS }));
    for (const status of [429, 503]) {
      const memory = memoryStore();
      fetchWithTimeout.mockResolvedValueOnce(new Response('nope', { status }));
      const first = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
      expect(first).toMatchObject({ success: false, outcome: 'failed' });
      expect(memory.records.get(KEY)?.status).toBe('failed');

      fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'm2' }), { status: 200 }));
      const retry = await runPlanWeeklyBrief({ now: new Date('2026-12-26T13:00:00Z'), dryRun: false, env: ENV, deps: { loadPlan, store: memory.store } });
      expect(retry).toMatchObject({ success: true, outcome: 'sent', attempts: 2, messageId: 'm2' });
    }
  });

  test('a DB failure fails the run without sending', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const memory = memoryStore();
    const get = vi.fn(async () => { throw new Error('turso down'); });
    const d = deps({ store: { ...memory.store, get } }, memory);
    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: false, outcome: 'failed', error: 'turso down' });
    expect(d.send).not.toHaveBeenCalled();
  });

  test('an empty week is skipped without touching Discord or the DB', async () => {
    const d = deps();
    const result = await runPlanWeeklyBrief({ now: new Date('2027-06-05T11:00:00Z'), dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: true, skipReason: 'no-items', itemCount: 0, text: null, outcome: null });
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.reads).toEqual([]);
  });

  test('off without the sheet id or the channel id: nothing loaded, sent or written', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const env of [{ ...ENV, GOOGLE_PLAN_SHEET_ID: '' }, { ...ENV, DISCORD_COMMUNITY_CHANNEL_ID: undefined }]) {
      const d = deps();
      const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env, deps: d.all });
      expect(result).toMatchObject({ success: true, skipReason: 'missing-config', text: null });
      expect(d.loadPlan).not.toHaveBeenCalled();
      expect(d.send).not.toHaveBeenCalled();
      expect(d.memory.reads).toEqual([]);
    }
  });

  test('off when the plan year cannot be told', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const undated = parsePlanSheet(sheet([{ id: 'u', 월: '1월', 주차: '1주', 구분: '활동', 제목: 'A' }]));
    const d = deps({ loadPlan: async () => ({ ok: true, rows: undated }) });
    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
    expect(result.skipReason).toBe('plan-year-unknown');
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.reads).toEqual([]);
  });

  test('the week belongs to the year of its Sunday', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // 12/28~1/3: the Sunday is in 2027, so it goes out (covered above). 12/21~12/27 2026 and 12/27 2027~1/2 2028 do not.
    for (const now of ['2026-12-19T11:00:00Z', '2027-12-25T11:00:00Z']) {
      const d = deps();
      const result = await runPlanWeeklyBrief({ now: new Date(now), dryRun: false, env: ENV, deps: d.all });
      expect(result).toMatchObject({ skipReason: 'out-of-plan-year', planYear: 2027 });
      expect(d.send).not.toHaveBeenCalled();
    }
  });

  test('a sheet read failure is reported in the result only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({ loadPlan: async () => ({ ok: false, error: new PlanReadError('read-failed', 'x') }) });
    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: false, env: ENV, deps: d.all });
    expect(result).toMatchObject({ success: false, planError: 'read-failed', text: null });
    expect(d.send).not.toHaveBeenCalled();
  });

  test('dry run returns the text, week, type and count without sending or reading the DB', async () => {
    const d = deps();
    const result = await runPlanWeeklyBrief({ now: SAT_2026_12_26, dryRun: true, env: ENV, deps: d.all });
    expect(result).toMatchObject({
      outcome: 'would-send',
      week: { monday: '2026-12-28', sunday: '2027-01-03' },
      type: 'plan_weekly_brief',
      sundayDate: '270103',
      itemCount: 6,
    });
    expect(result.text).toMatch(/^📅 다음 주 일정/);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.memory.reads).toEqual([]);
    expect(d.memory.writes).toEqual([]);
  });
});

test('vercel.json schedules the weekly brief for Saturday 20:00 KST', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  expect(config.crons).toContainEqual({ path: '/api/cron/discord/send-plan-weekly-brief', schedule: '0 11 * * 6' });
});
