// Pure logic for the plan reminder cron: turn the 「연간계획_봇」 tab's
// 리마인드 / 발송시각(KST) columns into the reminders due right now. Nothing
// here talks to Discord, Google or the DB, so the dry run renders exactly what
// the cron would send.

import { createHash } from 'node:crypto';

import { addDays, safeText, type PlanRow } from '@/lib/annual-plan/plan';

/** A reminder is still sent this long after its time, so a late or skipped cron run does not lose it. */
export const REMINDER_GRACE_MS = 90 * 60 * 1000;
/** Sends tried per reminder before it is left `failed` for the ops alert. */
export const REMINDER_MAX_ATTEMPTS = 3;
/** Titles that make an event big enough for the D-1 role mention. */
export const BIG_EVENT_KEYWORDS = ['수련회', '특별예배', '연합예배', '선교'] as const;
export const PLAN_REMINDER_TYPE_PREFIX = 'plan_reminder:';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const UNRESOLVED_PREFIX = '확인 필요';
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const TEXT_LIMIT = 300;

export interface PlanReminder {
  /** `plan_reminder:<16 hex>` — with `sundayDate`, the dedupe key in worship_prep_notifications. */
  type: string;
  /** YYMMDD of the representative row's Sunday, the same format `ppt_ready` rows use. */
  sundayDate: string;
  representativeId: string;
  rowIds: string[];
  sourceRow: string;
  /** `yyyy-mm-dd hh:mm` KST, as written in the sheet. */
  sendAt: string;
  offset: string;
  mention: boolean;
  text: string;
}

export interface ReminderPlan {
  due: PlanReminder[];
  /** `확인 필요(...)` send times: never sent, only counted. */
  unresolved: number;
  /** Send times that are not `yyyy-mm-dd hh:mm`, or rows whose two columns do not pair up. */
  malformed: number;
  /** Send times outside [Dec 1 of the year before the plan, Dec 31 of the plan year]. */
  outOfYear: number;
}

// ---------------------------------------------------------------- time

/** `yyyy-mm-dd hh:mm` in KST for an instant. */
export function toKstText(instant: Date): string {
  return new Date(instant.getTime() + KST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

/** The instant a `yyyy-mm-dd hh:mm` KST text names, or null when it is not one. */
export function parseKst(text: string): Date | null {
  const match = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  if (hour > 23 || minute > 59) return null;
  const instant = new Date(Date.UTC(year, month - 1, day, hour, minute) - KST_OFFSET_MS);
  return toKstText(instant) === `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}` ? instant : null;
}

function weekday(iso: string): string {
  return WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()];
}

/** The Sunday ending the Monday–Sunday week `iso` falls in (a Sunday is its own). */
function sundayOnOrAfter(iso: string): string {
  return addDays(iso, (7 - new Date(`${iso}T00:00:00Z`).getUTCDay()) % 7);
}

/** The Sunday the sheet's 월/주차 names (week n holds days 7n-6..7n), or null when that week has none. */
function sundayOfWeekKey(year: number, month: number, week: number): string | null {
  for (let day = 7 * week - 6; day <= 7 * week; day += 1) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const date = new Date(`${iso}T00:00:00Z`);
    if (date.getUTCMonth() !== month - 1) return null;
    if (date.getUTCDay() === 0) return iso;
  }
  return null;
}

export function toYYMMDD(iso: string): string {
  return iso.slice(2).replaceAll('-', '');
}

/**
 * The row's 기준 주일: the Sunday of the week its 시작일 is in; without a 시작일,
 * the Sunday its 월/주차 names in the plan year; failing both, the Sunday of the
 * send time's week.
 */
export function reminderSunday(row: PlanRow, planYear: number, sendAt: string): string {
  if (row.startDate) return toYYMMDD(sundayOnOrAfter(row.startDate));
  if (row.month && row.week) {
    const sunday = sundayOfWeekKey(planYear, row.month, row.week);
    if (sunday) return toYYMMDD(sunday);
  }
  return toYYMMDD(sundayOnOrAfter(sendAt.slice(0, 10)));
}

// ---------------------------------------------------------------- columns

/** Splits on commas outside parentheses, so `확인 필요(1/3, 저녁)` stays one value. Empty values are dropped. */
export function splitList(text: string): string[] {
  const values: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(' || char === '（') depth += 1;
    if ((char === ')' || char === '）') && depth > 0) depth -= 1;
    if ((char === ',' || char === '，') && depth === 0) {
      values.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  values.push(current);
  return values.map((value) => value.trim()).filter(Boolean);
}

/** `d-1 20:00` → `D-1 20:00`: one space between parts, upper case. */
export function normalizeOffset(token: string): string {
  return token.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** Exactly D-1, with or without a time after it (not D-10). */
export function isDayBefore(offset: string): boolean {
  return /^D\s*-\s*1(?!\d)/.test(normalizeOffset(offset));
}

export function isBigEvent(title: string): boolean {
  const compact = title.replace(/\s+/g, '');
  return BIG_EVENT_KEYWORDS.some((keyword) => compact.includes(keyword));
}

export function reminderType(title: string, startDate: string | null, offset: string): string {
  const digest = createHash('sha1').update(`${title}|${startDate ?? ''}|${normalizeOffset(offset)}`).digest('hex');
  return `${PLAN_REMINDER_TYPE_PREFIX}${digest.slice(0, 16)}`;
}

// ---------------------------------------------------------------- text

/** Text cannot ping @everyone/@here even if allowed_mentions were ever loosened. */
export function neutralizeMassMentions(text: string): string {
  return text.replace(/@(everyone|here)/gi, '@​$1');
}

/** `1/3(일)`. */
export function dayLabel(iso: string): string {
  const [, month, day] = iso.split('-').map(Number);
  return `${month}/${day}(${weekday(iso)})`;
}

function eventDateLabel(row: PlanRow): string | null {
  if (!row.startDate) return null;
  if (row.precision === 'month') return `${Number(row.startDate.slice(5, 7))}월`;
  if (row.endDate && row.endDate !== row.startDate) return `${dayLabel(row.startDate)}~${dayLabel(row.endDate)}`;
  return dayLabel(row.startDate);
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

export function renderReminderText(
  representative: PlanRow,
  group: readonly PlanRow[],
  sendAt: string,
  offset: string,
  roleMention: string | null,
): string {
  const titles = [...new Set(group.map((row) => safeText(row.title)).filter(Boolean))];
  const what = titles.join(' · ') || safeText(representative.title);
  const when = eventDateLabel(representative);

  let body: string;
  if (!representative.startDate || !when) {
    body = `📅 ${what} — 리마인드 ${normalizeOffset(offset)}`;
  } else {
    const days = daysBetween(sendAt.slice(0, 10), representative.startDate);
    if (days === 0) body = `📅 오늘 ${when} ${what}`;
    else if (days === 1) body = `📅 내일 ${when} ${what}`;
    else if (days > 1) body = `📅 ${when} ${what} — ${days}일 남았어요`;
    else body = `📅 ${when} ${what}`;
  }

  const text = neutralizeMassMentions(body);
  const clamped = text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT - 1)}…`;
  return roleMention ? `${roleMention} ${clamped}` : clamped;
}

// ---------------------------------------------------------------- planning

interface Slot {
  row: PlanRow;
  sendAt: string;
  offset: string;
}

function compareIds(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}

/** 활동 first, then the lowest id. */
export function pickRepresentative(rows: readonly PlanRow[]): PlanRow {
  return [...rows].sort((a, b) => {
    const activity = Number(b.category === '활동') - Number(a.category === '활동');
    return activity !== 0 ? activity : compareIds(a.id, b.id);
  })[0];
}

export interface PlanRemindersInput {
  rows: readonly PlanRow[];
  planYear: number;
  now: Date;
  /** DISCORD_PLAN_REMINDER_ROLE_ID, or null to mention nobody. */
  roleId: string | null;
}

/**
 * Every reminder due at `now`: its send time has passed by no more than
 * REMINDER_GRACE_MS. One source line that yields several rows (a service and
 * an activity) carries the same send times on each, so reminders go out once
 * per (원본행, 발송시각).
 */
export function planReminders({ rows, planYear, now, roleId }: PlanRemindersInput): ReminderPlan {
  const yearStart = `${planYear - 1}-12-01 00:00`;
  const yearEnd = `${planYear}-12-31 23:59`;
  const result: ReminderPlan = { due: [], unresolved: 0, malformed: 0, outOfYear: 0 };
  const groups = new Map<string, Slot[]>();

  for (const row of rows) {
    const offsets = splitList(row.reminders);
    const times = splitList(row.sendTimes);
    if (times.length === 0) continue;
    if (offsets.length !== times.length) {
      // The 1:1 order is the only link between an offset and its time; without it neither can be trusted.
      result.malformed += times.length;
      continue;
    }

    times.forEach((time, index) => {
      if (time.startsWith(UNRESOLVED_PREFIX)) {
        result.unresolved += 1;
        return;
      }
      const instant = parseKst(time);
      if (!instant) {
        result.malformed += 1;
        return;
      }
      const sendAt = toKstText(instant);
      if (sendAt < yearStart || sendAt > yearEnd) {
        result.outOfYear += 1;
        return;
      }
      const elapsed = now.getTime() - instant.getTime();
      if (elapsed < 0 || elapsed > REMINDER_GRACE_MS) return;

      const key = `${row.sourceRow || `id:${row.id}`}\u0000${sendAt}`;
      const slots = groups.get(key) ?? [];
      slots.push({ row, sendAt, offset: offsets[index] });
      groups.set(key, slots);
    });
  }

  for (const slots of groups.values()) {
    const group = slots.map((slot) => slot.row);
    const representative = pickRepresentative(group);
    const { sendAt, offset } = slots.find((slot) => slot.row === representative)!;
    const mention = Boolean(roleId) && isDayBefore(offset) && isBigEvent(representative.title);
    result.due.push({
      type: reminderType(representative.title, representative.startDate, offset),
      sundayDate: reminderSunday(representative, planYear, sendAt),
      representativeId: representative.id,
      rowIds: group.map((row) => row.id),
      sourceRow: representative.sourceRow,
      sendAt,
      offset: normalizeOffset(offset),
      mention,
      text: renderReminderText(representative, group, sendAt, offset, mention ? `<@&${roleId}>` : null),
    });
  }

  result.due.sort((a, b) => a.sendAt.localeCompare(b.sendAt) || compareIds(a.representativeId, b.representativeId));
  return result;
}
