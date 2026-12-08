// Pure logic for the Saturday brief: every annual-plan entry in the coming
// Monday–Sunday week, as one message for 🌏-청년공동체. Nothing here talks to
// Discord, Google or the DB, so the dry run renders exactly what the cron sends.

import {
  PRIVATE_INFO,
  addDays,
  parseSermonTitle,
  planWeekOf,
  rowFallsInWeek,
  safeText,
  selectWorshipRows,
  type PlanRow,
  type PlanWeek,
} from '@/lib/annual-plan/plan';
import { dayLabel, neutralizeMassMentions, toKstText } from '@/lib/annual-plan/reminders';

export const PLAN_WEEKLY_BRIEF_TYPE = 'plan_weekly_brief';
/** Discord's message limit. */
export const BRIEF_MESSAGE_LIMIT = 2000;
const LINE_LIMIT = 300;
const UNRESOLVED_NOTE = '확인 필요';

export interface BriefItem {
  rowIds: string[];
  line: string;
}

export interface WeeklyBrief {
  week: PlanWeek;
  items: BriefItem[];
  /** The message, or null when the week has nothing in it. */
  text: string | null;
}

/**
 * The Monday–Sunday week after the one `now` falls in, by the KST calendar.
 * The Saturday 20:00 KST run, and any run up to Sunday 23:59 KST, gets the
 * week starting the coming Monday.
 */
export function briefWeekFor(now: Date): PlanWeek {
  const today = toKstText(now).slice(0, 10);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const monday = addDays(today, (8 - weekday) % 7 || 7);
  return planWeekOf(addDays(monday, 6));
}

function shortDate(iso: string): string {
  const [, month, day] = iso.split('-').map(Number);
  return `${month}/${day}`;
}

/** `1/3(일)`, `1/1~2/28`, `3월~5월`, or empty for a row matched by 월/주차 alone. */
function briefDateLabel(row: PlanRow): string {
  if (!row.startDate) return '';
  if (row.precision === 'month') {
    const start = Number(row.startDate.slice(5, 7));
    const end = row.endDate ? Number(row.endDate.slice(5, 7)) : start;
    return end !== start ? `${start}월~${end}월` : `${start}월`;
  }
  if (row.endDate && row.endDate !== row.startDate) return `${shortDate(row.startDate)}~${shortDate(row.endDate)}`;
  return dayLabel(row.startDate);
}

function worshipText(row: PlanRow): string {
  if (PRIVATE_INFO.test(row.title)) return safeText(row.title);
  const sermon = parseSermonTitle(row.title);
  // A service with both parts reads as a sermon; 청년예배 없음 / 연합예배 / 성찬 and the like stay as written.
  if (sermon.scripture && sermon.title) return `${sermon.scripture} 「${sermon.title}」`;
  return safeText(row.title);
}

function entryText(row: PlanRow): string {
  if (row.category !== '메모') return safeText(row.title || row.memo || row.note);
  const text = [row.title, row.memo].filter(Boolean).join(' / ');
  return `메모: ${safeText(text || row.note)}`;
}

function compareRows(a: PlanRow, b: PlanRow): number {
  if (a.startDate !== b.startDate) {
    if (!a.startDate) return 1;
    if (!b.startDate) return -1;
    return a.startDate.localeCompare(b.startDate);
  }
  return a.id.localeCompare(b.id, 'en', { numeric: true });
}

/** Cuts at LINE_LIMIT without splitting a surrogate pair (an emoji) in half. */
export function clampLine(line: string): string {
  if (line.length <= LINE_LIMIT) return line;
  const cut = line.slice(0, LINE_LIMIT - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** Keeps as many lines as fit under the limit and counts the rest as `…외 N건`. */
export function fitMessage(header: string, lines: readonly string[], limit = BRIEF_MESSAGE_LIMIT): string {
  const full = [header, ...lines].join('\n');
  if (full.length <= limit) return full;
  for (let kept = lines.length - 1; kept > 0; kept -= 1) {
    const text = [header, ...lines.slice(0, kept), `…외 ${lines.length - kept}건`].join('\n');
    if (text.length <= limit) return text;
  }
  // Every line is clamped to LINE_LIMIT, so the header and one line always fit; this is only reached in tests with a tiny limit.
  return [header, `…외 ${lines.length}건`].join('\n');
}

/**
 * Every plan entry in `week`, whether or not it has a reminder: the week's
 * 예배 row by 월/주차, then every other row by plan.ts's week rule (dated rows
 * by overlap, month-precision rows only in the week they start, undated rows
 * by 월/주차). Copies of one source line show once:
 * - a titled row merges by 원본행 + 제목 + 시작일 + 종료일, whatever its 구분 or
 *   비고, so a service and its activity copy are one line (a 메모 row also keys
 *   on its 메모 text, which is what it shows);
 * - without 원본행, only rows rendering exactly the same line merge;
 * - an untitled row (a 메모 or 비고 alone) merges only with a row of the same
 *   원본행 rendering the same line, and never without 원본행.
 * The merged line is the service's when the group has one, and carries
 * `(확인 필요)` when any row in it does.
 */
export function renderWeeklyBrief(rows: readonly PlanRow[], week: PlanWeek): WeeklyBrief {
  const worship = selectWorshipRows(rows, week.sunday);
  const others = rows
    .filter((row) => row.category !== '예배' && rowFallsInWeek(row, week))
    .sort(compareRows);

  interface Group {
    rowIds: string[];
    text: string;
    isWorship: boolean;
    unresolved: boolean;
  }
  const groups = new Map<string, Group>();
  const add = (row: PlanRow, text: string, isWorship: boolean) => {
    const unresolved = row.note.includes(UNRESOLVED_NOTE);
    const rendered = `${text}${unresolved ? '\u0000?' : ''}`;
    const key = row.title && row.sourceRow
      ? // A 메모 row's text is its 메모 column, so two memos under one title are two entries, not copies.
        ['copy', row.sourceRow, safeText(row.title), row.startDate ?? '', row.endDate ?? '', row.category === '메모' ? `memo:${row.memo}` : ''].join('\u0000')
      : row.title
        ? ['line', rendered].join('\u0000')
        : row.sourceRow
          ? ['untitled', row.sourceRow, rendered].join('\u0000')
          : ['id', row.id].join('\u0000');
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { rowIds: [row.id], text, isWorship, unresolved });
      return;
    }
    group.rowIds.push(row.id);
    group.unresolved ||= unresolved;
    if (isWorship && !group.isWorship) Object.assign(group, { text, isWorship });
  };
  worship.forEach((row) => add(row, `주일 예배: ${worshipText(row)}`, true));
  others.forEach((row) => {
    const label = briefDateLabel(row);
    add(row, `${label ? `${label} ` : ''}${entryText(row)}`, false);
  });

  const items = [...groups.values()].map(({ rowIds, text, unresolved }): BriefItem => ({
    rowIds,
    line: clampLine(neutralizeMassMentions(`· ${text}${unresolved ? ' (확인 필요)' : ''}`)),
  }));

  if (items.length === 0) return { week, items, text: null };
  const header = `📅 다음 주 일정 (${shortDate(week.monday)} ~ ${shortDate(week.sunday)})`;
  return { week, items, text: fitMessage(header, items.map((item) => item.line)) };
}
