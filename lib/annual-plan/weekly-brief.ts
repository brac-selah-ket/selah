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

function clampLine(line: string): string {
  return line.length <= LINE_LIMIT ? line : `${line.slice(0, LINE_LIMIT - 1)}…`;
}

/** Keeps as many lines as fit under the limit and counts the rest as `…외 N건`. */
export function fitMessage(header: string, lines: readonly string[], limit = BRIEF_MESSAGE_LIMIT): string {
  const full = [header, ...lines].join('\n');
  if (full.length <= limit) return full;
  for (let kept = lines.length - 1; kept >= 0; kept -= 1) {
    const text = [header, ...lines.slice(0, kept), `…외 ${lines.length - kept}건`].join('\n');
    if (text.length <= limit) return text;
  }
  return header.slice(0, limit);
}

/**
 * Every plan entry in `week`, whether or not it has a reminder: the week's
 * 예배 row by 월/주차, then every other row by plan.ts's week rule (dated rows
 * by overlap, month-precision rows only in the week they start, undated rows
 * by 월/주차). Records with the same title and dates — one source line split
 * into several rows — show once.
 */
export function renderWeeklyBrief(rows: readonly PlanRow[], week: PlanWeek): WeeklyBrief {
  const worship = selectWorshipRows(rows, week.sunday);
  const others = rows
    .filter((row) => row.category !== '예배' && rowFallsInWeek(row, week))
    .sort(compareRows);

  const groups = new Map<string, { rows: PlanRow[]; text: string }>();
  const add = (row: PlanRow, text: string) => {
    const key = `${safeText(row.title)}\u0000${row.startDate ?? ''}\u0000${row.endDate ?? ''}`;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { rows: [row], text });
  };
  worship.forEach((row) => add(row, `주일 예배: ${worshipText(row)}`));
  others.forEach((row) => {
    const label = briefDateLabel(row);
    add(row, `${label ? `${label} ` : ''}${entryText(row)}`);
  });

  const items = [...groups.values()].map(({ rows: grouped, text }): BriefItem => {
    const unresolved = grouped.some((row) => row.note.includes(UNRESOLVED_NOTE));
    return {
      rowIds: grouped.map((row) => row.id),
      line: clampLine(neutralizeMassMentions(`· ${text}${unresolved ? ' (확인 필요)' : ''}`)),
    };
  });

  if (items.length === 0) return { week, items, text: null };
  const header = `📅 다음 주 일정 (${shortDate(week.monday)} ~ ${shortDate(week.sunday)})`;
  return { week, items, text: fitMessage(header, items.map((item) => item.line)) };
}
