// Pure logic for the 「연간계획_봇」 tab: parse its rows, find what belongs to a
// worship week, and render the two bot messages a worship thread carries.
// Nothing here talks to Discord or Google, so the cron, the slash command, the
// dry run and the smoke script all render exactly the same text.

import { parseScripture } from '@/lib/discord-parser/scripture';

export const PLAN_SHEET_TAB = '연간계획_봇';

export type DatePrecision = 'day' | 'range' | 'month' | 'unknown';

export interface PlanRow {
  id: string;
  month: number | null;
  week: number | null;
  category: string;
  title: string;
  startDate: string | null;
  endDate: string | null;
  precision: DatePrecision;
  note: string;
  memo: string;
  /** 원본행: the line of the source sheet this row came from. One source line can yield several rows. */
  sourceRow: string;
  /** 리마인드 as written, e.g. `D-7, D-1`. */
  reminders: string;
  /** 발송시각(KST), comma separated `yyyy-mm-dd hh:mm` in the same order as `reminders`. */
  sendTimes: string;
}

export interface WeekKey {
  month: number;
  week: number;
}

export interface PlanWeek {
  sunday: string;
  monday: string;
  key: WeekKey;
}

export type PlanReadErrorKind = 'missing-config' | 'bad-header' | 'read-failed';

export class PlanReadError extends Error {
  readonly kind: PlanReadErrorKind;

  constructor(kind: PlanReadErrorKind, message: string) {
    super(message);
    this.name = 'PlanReadError';
    this.kind = kind;
  }
}

export type PlanLoad = { ok: true; rows: PlanRow[] } | { ok: false; error: PlanReadError };

export interface HumanKeys {
  scripture: boolean;
  title: boolean;
}

/** What the thread already holds, as far as prefill could read it. */
export interface ThreadContext {
  human: HumanKeys;
  /** A bot `말씀:/제목:` template is already in the thread. */
  hasTemplate: boolean;
  /**
   * The thread has more messages than one read returns, so a person's
   * `말씀:/제목:` or the bot's own template may be out of sight.
   */
  historyTruncated: boolean;
}

export const EMPTY_THREAD: ThreadContext = {
  human: { scripture: false, title: false },
  hasTemplate: false,
  historyTruncated: false,
};

/**
 * Why prefill posts nothing at all for a Sunday:
 * - `out-of-plan-year`: the Sunday is not in the plan's year (December 2026
 *   threads would otherwise match the plan's December rows by 월/주차).
 * - `plan-year-unknown`: no dated row says which year the plan is for.
 * - `missing-config`: GOOGLE_PLAN_SHEET_ID is not set, so the feature is off.
 */
export type PrefillSkipReason = 'out-of-plan-year' | 'plan-year-unknown' | 'missing-config';

export interface PrefillPreview {
  sundayDate: string;
  /** `말씀:`/`제목:` message, or null when there is nothing the bot should fill. */
  template: string | null;
  /** The ✅/❓/⚠️ comment, or null when `skipReason` says to post nothing. */
  comment: string | null;
  matchedRowIds: string[];
  planError: PlanReadErrorKind | null;
  planYear: number | null;
  skipReason: PrefillSkipReason | null;
}

const REQUIRED_HEADERS = ['id', '월', '주차', '구분', '제목'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMENT_LIMIT = 1900;
const COMMENT_FIRST_LINE = /^(✅|❓|⚠️) 연간계획/;

// ---------------------------------------------------------------- dates

function isoToDay(iso: string): number {
  const [year, month, day] = iso.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function dayToIso(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  return dayToIso(isoToDay(iso) + days);
}

export function isoFromYYMMDD(yymmdd: string): string {
  return `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
}

/** The sheet's 월/주차 for a Sunday: week n of a month holds days 7n-6..7n. */
export function weekKeyFor(iso: string): WeekKey {
  const [, month, day] = iso.split('-').map(Number);
  return { month, week: Math.ceil(day / 7) };
}

/** Monday through Sunday, ending on the worship Sunday. */
export function planWeekOf(sundayIso: string): PlanWeek {
  return { sunday: sundayIso, monday: addDays(sundayIso, -6), key: weekKeyFor(sundayIso) };
}

// Google serial dates count days from 1899-12-30.
const SHEET_EPOCH_DAY = Date.UTC(1899, 11, 30) / DAY_MS;

export function parseSheetDate(value: string | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;

  if (/^\d+(\.\d+)?$/.test(text)) {
    const serial = Math.floor(Number(text));
    return serial > 0 ? dayToIso(SHEET_EPOCH_DAY + serial) : null;
  }

  const match = text.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (!match) return null;
  const iso = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  return dayToIso(isoToDay(iso)) === iso ? iso : null;
}

// ---------------------------------------------------------------- sheet rows

function leadingNumber(value: string | undefined): number | null {
  const match = value?.trim().match(/^(\d{1,2})/);
  return match ? Number(match[1]) : null;
}

function toPrecision(value: string | undefined): DatePrecision {
  const text = value?.trim().toLowerCase();
  return text === 'day' || text === 'range' || text === 'month' ? text : 'unknown';
}

/** Maps the tab by header name, so reordering columns in the sheet does not break the bot. */
export function parsePlanSheet(values: string[][]): PlanRow[] {
  const header = (values[0] ?? []).map((cell) => String(cell ?? '').trim());
  const missing = REQUIRED_HEADERS.filter((name) => !header.includes(name));
  if (missing.length > 0) {
    throw new PlanReadError('bad-header', `${PLAN_SHEET_TAB} is missing headers: ${missing.join(', ')}`);
  }

  const column = (name: string) => header.indexOf(name);
  const cell = (row: string[], name: string): string => {
    const index = column(name);
    return index < 0 ? '' : String(row[index] ?? '').trim();
  };

  return values
    .slice(1)
    .map((row, index): PlanRow => ({
      id: cell(row, 'id') || `row-${index + 2}`,
      month: leadingNumber(cell(row, '월')),
      week: leadingNumber(cell(row, '주차')),
      category: cell(row, '구분'),
      title: cell(row, '제목'),
      startDate: parseSheetDate(cell(row, '시작일')),
      endDate: parseSheetDate(cell(row, '종료일')),
      precision: toPrecision(cell(row, '날짜정밀도')),
      note: cell(row, '비고'),
      memo: cell(row, '메모'),
      sourceRow: cell(row, '원본행'),
      reminders: cell(row, '리마인드'),
      sendTimes: cell(row, '발송시각(KST)'),
    }))
    .filter((row) => row.title || row.memo || row.note);
}

// ---------------------------------------------------------------- week matching

function keyMatches(row: PlanRow, key: WeekKey): boolean {
  return row.month === key.month && row.week === key.week;
}

function overlaps(start: string, end: string, week: PlanWeek): boolean {
  return start <= week.sunday && end >= week.monday;
}

/**
 * Rows with dates go by their dates; a month-precision row (e.g. 3~5월 대면심방)
 * only shows in the week it starts, or it would repeat for three months. Rows
 * without dates fall back to 월/주차.
 */
export function rowFallsInWeek(row: PlanRow, week: PlanWeek): boolean {
  if (!row.startDate) return keyMatches(row, week.key);
  if (row.precision === 'month') return row.startDate >= week.monday && row.startDate <= week.sunday;
  return overlaps(row.startDate, row.endDate ?? row.startDate, week);
}

/** The service row is matched by 월/주차 only — that is how the plan is written. */
export function selectWorshipRows(rows: readonly PlanRow[], sundayIso: string): PlanRow[] {
  const key = weekKeyFor(sundayIso);
  return rows.filter((row) => row.category === '예배' && keyMatches(row, key));
}

// ---------------------------------------------------------------- worship title

const QUOTES = /^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g;

function stripQuotes(value: string): string {
  return value.replace(QUOTES, '').trim();
}

export interface SermonParts {
  scripture: string | null;
  title: string | null;
}

/** `"마 16:13-19\n“예수, 그리스도 하나님의 아들”"` → 말씀 + 제목. Anything else yields what it can. */
export function parseSermonTitle(raw: string): SermonParts {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { scripture: null, title: null };

  const [first, ...rest] = lines;
  const firstIsScripture = parseScripture(first) !== null;

  if (rest.length === 0) {
    return { scripture: firstIsScripture ? first : null, title: null };
  }

  const title = stripQuotes(rest.join(' '));
  return { scripture: firstIsScripture ? first : null, title: title || null };
}

// ---------------------------------------------------------------- rendering

export const PRIVATE_INFO = /교적|명단|연락처|전화번호|주민등록|01[016-9][-\s.]?\d{3,4}[-\s.]?\d{4}/;

function oneLine(value: string): string {
  return value.replace(/\s*\n\s*/g, ' / ').trim();
}

// A sheet bullet (`* `, `• `, `· `, `- `) at the start of a line. It needs a space
// after it, so `*중요*` or `-5도` is left alone, and only the leading marker goes.
const LEADING_BULLET = /^[ \t]*[*•·-][ \t]+/;

function stripBullets(value: string): string {
  return value
    .split('\n')
    .map((line) => line.replace(LEADING_BULLET, ''))
    .join('\n');
}

/** Never echoes anything that looks like a roster or a phone number, even if someone pastes one into the plan. */
export function safeText(value: string): string {
  return PRIVATE_INFO.test(value) ? '(개인정보로 보이는 내용이라 생략)' : oneLine(value);
}

function shortDate(iso: string): string {
  const [, month, day] = iso.split('-').map(Number);
  return `${month}/${day}`;
}

function dateLabel(row: PlanRow): string {
  if (!row.startDate) return '';
  if (row.precision === 'month') {
    const startMonth = Number(row.startDate.slice(5, 7));
    const endMonth = row.endDate ? Number(row.endDate.slice(5, 7)) : startMonth;
    return endMonth !== startMonth ? ` (${startMonth}월~${endMonth}월)` : ` (${startMonth}월)`;
  }
  if (row.endDate && row.endDate !== row.startDate) return ` (${shortDate(row.startDate)}~${shortDate(row.endDate)})`;
  return ` (${shortDate(row.startDate)})`;
}

const SPECIAL_SERVICES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '청년예배 없음', pattern: /청년\s*예배\s*없음/ },
  { label: '연합예배', pattern: /연합\s*예배/ },
  { label: '성찬', pattern: /성찬/ },
  { label: '특별예배', pattern: /특별\s*예배|헌신\s*예배/ },
];

function specialLabels(title: string): string[] {
  return SPECIAL_SERVICES.filter(({ pattern }) => pattern.test(title)).map(({ label }) => label);
}

/** A service with no sermon of its own (no youth service, a joint service) is not something to ask about. */
function expectsSermon(title: string): boolean {
  return !/청년\s*예배\s*없음|연합\s*예배/.test(title);
}

function weekLabel(sundayIso: string): string {
  const { month, week } = weekKeyFor(sundayIso);
  return `${sundayIso.slice(0, 4)}년 ${month}월 ${week}주 (${shortDate(sundayIso)} 주일)`;
}

function clamp(text: string): string {
  return text.length <= COMMENT_LIMIT ? text : `${text.slice(0, COMMENT_LIMIT - 1)}…`;
}

export function isPlanCommentMessage(content: string): boolean {
  return COMMENT_FIRST_LINE.test(content.trim());
}

export function buildPlanTemplate(sermon: SermonParts, human: HumanKeys): string | null {
  const lines: string[] = [];
  if (sermon.scripture && !human.scripture) lines.push(`말씀: ${sermon.scripture}`);
  if (sermon.title && !human.title) lines.push(`제목: ${sermon.title}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

export function describePlanError(kind: PlanReadErrorKind): string {
  switch (kind) {
    case 'missing-config':
      return 'GOOGLE_PLAN_SHEET_ID가 설정되지 않았어요.';
    case 'bad-header':
      return `${PLAN_SHEET_TAB} 탭의 헤더가 예상과 달라요.`;
    case 'read-failed':
      return '시트를 읽지 못했어요(권한 또는 네트워크).';
  }
}

export function buildPlanWarning(sundayIso: string, error: PlanReadError): string {
  return [
    `⚠️ 연간계획 ${weekLabel(sundayIso)}`,
    '연간계획을 읽지 못해서 이번 주 내용을 채우지 못했어요. 스레드는 그대로 쓰시면 돼요.',
    `사유: ${describePlanError(error.kind)}`,
    '고친 뒤 이 스레드에서 /연간계획반영 을 실행하면 다시 채워요.',
  ].join('\n');
}

/**
 * Renders both slots for one Sunday. Every comment line starts with a label or
 * `- `, never `말씀:`/`제목:`/`찬양:`, so parse-comments can never read it.
 */
/** The year most dated rows start in, or null when no row has a date or two years tie. */
export function planYear(rows: readonly PlanRow[]): number | null {
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (!row.startDate) continue;
    const year = Number(row.startDate.slice(0, 4));
    counts.set(year, (counts.get(year) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0 || (ranked.length > 1 && ranked[0][1] === ranked[1][1])) return null;
  return ranked[0][0];
}

function skipped(sundayIso: string, reason: PrefillSkipReason, year: number | null, planError: PlanReadErrorKind | null): PrefillPreview {
  return { sundayDate: sundayIso, template: null, comment: null, matchedRowIds: [], planError, planYear: year, skipReason: reason };
}

export function renderPlanPrefill(sundayIso: string, plan: PlanLoad, thread: ThreadContext = EMPTY_THREAD): PrefillPreview {
  if (!plan.ok) {
    if (plan.error.kind === 'missing-config') return skipped(sundayIso, 'missing-config', null, 'missing-config');
    return {
      sundayDate: sundayIso,
      template: null,
      comment: buildPlanWarning(sundayIso, plan.error),
      matchedRowIds: [],
      planError: plan.error.kind,
      planYear: null,
      skipReason: null,
    };
  }

  const year = planYear(plan.rows);
  if (year === null) return skipped(sundayIso, 'plan-year-unknown', null, null);
  if (year !== Number(sundayIso.slice(0, 4))) return skipped(sundayIso, 'out-of-plan-year', year, null);

  const thisWeek = planWeekOf(sundayIso);
  const nextWeek = planWeekOf(addDays(sundayIso, 7));
  const matched = new Set<string>();
  const checks: string[] = [];

  const worshipRows = selectWorshipRows(plan.rows, sundayIso);
  worshipRows.forEach((row) => matched.add(row.id));
  const worship = worshipRows[0] ?? null;
  if (worshipRows.length > 1) {
    checks.push(`이번 주 예배 행이 ${worshipRows.length}개예요. 첫 행(${worship!.id})만 썼어요: ${worshipRows.map((row) => row.id).join(', ')}`);
  }

  let template: string | null = null;
  // Whether the plan itself has a sermon for this week, before people's keys are taken out.
  let planHasSermon = false;
  if (!worship) {
    checks.push('이번 주 예배 행이 연간계획에 없어요.');
  } else if (PRIVATE_INFO.test(worship.title)) {
    checks.push('예배 제목에 개인정보로 보이는 내용이 있어 채우지 않았어요.');
  } else if (expectsSermon(worship.title)) {
    const parsed = parseSermonTitle(worship.title);
    // `특별예배 1\n(청년헌신예배)` has two lines but no sermon in it.
    const sermon = parsed.scripture || specialLabels(worship.title).length === 0 ? parsed : { scripture: null, title: null };
    planHasSermon = Boolean(sermon.scripture || sermon.title);
    template = buildPlanTemplate(sermon, thread.human);
    if (!sermon.scripture && !sermon.title) {
      checks.push(`말씀·제목을 뽑지 못했어요 (원문: ${oneLine(worship.title)}). 스레드에 「말씀: …」「제목: …」으로 적어 주세요`);
    } else if (!sermon.scripture) {
      checks.push(`말씀 구절을 알아보지 못했어요 (원문: ${oneLine(worship.title)})`);
    } else if (!sermon.title) {
      checks.push(`설교 제목을 찾지 못했어요 (원문: ${oneLine(worship.title)})`);
    }
  }

  if (thread.historyTruncated && template) {
    // Out of sight could be a person's 말씀/제목 or the bot's own template; posting would override or duplicate them.
    template = null;
    checks.push('스레드 메시지가 많아(100개 이상) 말씀/제목 템플릿은 생략했어요. 직접 확인해 주세요.');
  } else if (!planHasSermon && thread.hasTemplate) {
    checks.push('연간계획에 이번 주 말씀/제목이 없지만, 기존 말씀/제목 템플릿은 그대로 뒀어요. 필요하면 직접 고쳐 주세요.');
  }

  const activitiesIn = (week: PlanWeek) =>
    plan.rows.filter((row) => row.category === '활동' && rowFallsInWeek(row, week));
  const thisActivities = activitiesIn(thisWeek);
  // A row spanning both weeks (1/31~2/5) is already listed under 이번 주.
  const thisActivityIds = new Set(thisActivities.map((row) => row.id));
  const nextActivities = activitiesIn(nextWeek).filter((row) => !thisActivityIds.has(row.id));

  const specials = new Set<string>();
  for (const row of [...worshipRows, ...thisActivities]) {
    for (const label of specialLabels(row.title)) {
      const text = safeText(row.title);
      specials.add(text === label ? label : `${label}: ${text}`);
      matched.add(row.id);
    }
  }

  const weekRows = plan.rows.filter((row) =>
    row.category === '예배' ? worshipRows.includes(row) : rowFallsInWeek(row, thisWeek),
  );
  // Sheet memos are information, not problems: they get their own 메모 section and
  // keep the comment ✅. One memo pasted onto several rows shows once.
  const memos = new Set<string>();
  for (const row of weekRows) {
    const memo = row.category === '메모' ? [row.title, row.memo].filter(Boolean).join(' / ') : row.memo;
    const unresolved = row.note.includes('확인 필요');
    const memoText = memo ? safeText(stripBullets(memo)).trim() : '';
    if (memoText) memos.add(memoText);
    if (unresolved) checks.push(`${safeText(row.title || row.category)}: ${safeText(row.note)}`);
    if (memo || unresolved) matched.add(row.id);
  }

  const activityLine = (row: PlanRow) => {
    matched.add(row.id);
    return `- ${safeText(row.title)}${dateLabel(row)}`;
  };

  const lines = [`${checks.length > 0 ? '❓' : '✅'} 연간계획 ${weekLabel(sundayIso)}`];
  if (specials.size > 0) lines.push('특이사항:', ...[...specials].map((item) => `- ${item}`));
  if (thisActivities.length > 0) lines.push('이번 주 활동:', ...thisActivities.map(activityLine));
  if (nextActivities.length > 0) lines.push('다음 주 활동(광고 후보):', ...nextActivities.map(activityLine));
  if (memos.size > 0) lines.push('메모:', ...[...memos].map((item) => `- ${item}`));
  if (checks.length > 0) lines.push('확인 필요:', ...checks.map((item) => `- ${item}`));
  if (lines.length === 1) lines.push('이번 주는 특이사항이 없어요.');

  return {
    sundayDate: sundayIso,
    template,
    comment: clamp(lines.join('\n')),
    matchedRowIds: [...matched],
    planError: null,
    planYear: year,
    skipReason: null,
  };
}
