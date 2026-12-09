// Pure logic for the daily ops alert to #임원: what in the plan crons needs a
// person, as items with a stable dedupe key each, and the one message that
// lists them. Nothing here talks to Discord, Google or the DB.

import { createHash } from 'node:crypto';

import { describePlanError, isoFromYYMMDD, safeText, type PlanReadErrorKind, type PlanRow } from '@/lib/annual-plan/plan';
import {
  PLAN_REMINDER_TYPE_PREFIX,
  dayLabel,
  neutralizeMassMentions,
  normalizeOffset,
  parseKst,
  reminderType,
  splitList,
  toKstText,
} from '@/lib/annual-plan/reminders';
import { PLAN_WEEKLY_BRIEF_TYPE, clampLine } from '@/lib/annual-plan/weekly-brief';
import type { WorshipPrepNotificationRecord } from '@/lib/discord-sync/worship-prep-notification-state';

export const PLAN_OPS_TYPE_PREFIX = 'plan_ops:';
/** `sunday_date` of every item that comes from the sheet rather than a notification row. Never changes, so a sent item stays sent. */
export const PLAN_OPS_SUNDAY_DATE = 'plan-ops';
/** A reminder or brief row still `pending` this long after its last attempt may or may not have gone out. */
export const PLAN_DELIVERY_STALE_MS = 60 * 60 * 1000;
/** Discord's message limit. */
export const OPS_MESSAGE_LIMIT = 2000;

const UNRESOLVED = '확인 필요';
/** Room kept for a `…외 N건` line, so a message rebuilt from fewer items still fits. */
const MORE_LINE_RESERVE = 16;

export type OpsItemKind =
  /** A reminder or weekly brief Discord refused; the row is `failed`. */
  | 'delivery-failed'
  /** A reminder or weekly brief still `pending` over an hour after its attempt: a timeout, a crash, or an unrecorded result. */
  | 'delivery-unknown'
  /** The bot tab could not be read (bad-header / read-failed). Also why a worship thread got ⚠️ instead of the plan. */
  | 'plan-sheet'
  /** No dated row says which year the plan is for; every plan cron is off. */
  | 'plan-year-unknown'
  /** A 발송시각 written as `확인 필요(...)`. */
  | 'plan-unresolved-time'
  /** 리마인드 and 발송시각 do not pair up, or a 발송시각 is not `yyyy-mm-dd hh:mm`. */
  | 'plan-malformed'
  /** 비고 says `확인 필요`. */
  | 'plan-note';

const KIND_ORDER: readonly OpsItemKind[] = [
  'delivery-failed',
  'delivery-unknown',
  'plan-sheet',
  'plan-year-unknown',
  'plan-malformed',
  'plan-unresolved-time',
  'plan-note',
];

export interface OpsItem {
  kind: OpsItemKind;
  /** What the item is about: a notification row, a source line, a read error. */
  key: string;
  /** What is wrong with it. A change here is a new item. */
  detail: string;
  /** `plan_ops:<16 hex>`, with `sundayDate` the dedupe key in worship_prep_notifications. */
  type: string;
  sundayDate: string;
  line: string;
}

export function opsType(kind: OpsItemKind, key: string, detail: string): string {
  const digest = createHash('sha1').update(`${kind}|${key}|${detail}`).digest('hex');
  return `${PLAN_OPS_TYPE_PREFIX}${digest.slice(0, 16)}`;
}

function item(kind: OpsItemKind, key: string, detail: string, sundayDate: string, line: string): OpsItem {
  return { kind, key, detail, type: opsType(kind, key, detail), sundayDate, line };
}

function quote(title: string): string {
  return title ? `「${safeText(title)}」` : '(제목 없음)';
}

function sundayLabel(yymmdd: string): string {
  return /^\d{6}$/.test(yymmdd) ? dayLabel(isoFromYYMMDD(yymmdd)) : yymmdd;
}

// ---------------------------------------------------------------- deliveries

/** `plan_reminder:<hash>` → `리마인드 「제목」 D-1`, for every 리마인드 the sheet has, so a failed row can be named. */
export function reminderLabels(rows: readonly PlanRow[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const row of rows) {
    if (!row.title) continue;
    for (const offset of splitList(row.reminders)) {
      const type = reminderType(row.title, row.startDate, offset);
      if (!labels.has(type)) labels.set(type, `리마인드 ${quote(row.title)} ${normalizeOffset(offset)}`);
    }
  }
  return labels;
}

function deliveryLabel(record: WorshipPrepNotificationRecord, labels: ReadonlyMap<string, string>): string {
  if (record.type === PLAN_WEEKLY_BRIEF_TYPE) return `주간 브리핑 (${sundayLabel(record.sundayDate)} 주일 주)`;
  const name = labels.get(record.type) ?? `리마인드 ${record.type}`;
  return `${name} (기준 주일 ${sundayLabel(record.sundayDate)})`;
}

/**
 * One item per `failed` or long-`pending` reminder/brief row. The key is the
 * row itself, so a row that fails again stays one item; a row that goes from
 * `failed` to an unknown send is a new one.
 */
export function deliveryItems(records: readonly WorshipPrepNotificationRecord[], labels: ReadonlyMap<string, string>): OpsItem[] {
  return records
    .filter((record) => record.type.startsWith(PLAN_REMINDER_TYPE_PREFIX) || record.type === PLAN_WEEKLY_BRIEF_TYPE)
    .filter((record) => record.status === 'failed' || record.status === 'pending')
    .map((record) => {
      const key = `${record.sundayDate}|${record.type}`;
      const what = deliveryLabel(record, labels);
      return record.status === 'failed'
        ? item('delivery-failed', key, '', record.sundayDate, `· 발송 실패: ${what}, 시도 ${record.attempts}회`)
        : item('delivery-unknown', key, '', record.sundayDate, `· 발송 여부 불확실(1시간 넘게 결과 기록 없음): ${what}. 채널을 확인해 주세요`);
    });
}

// ---------------------------------------------------------------- sheet

export function sheetErrorItem(kind: Exclude<PlanReadErrorKind, 'missing-config'>): OpsItem {
  return item('plan-sheet', kind, '', PLAN_OPS_SUNDAY_DATE, `· 연간계획 시트를 읽지 못함: ${describePlanError(kind)} 리마인드·주간 브리핑이 멈추고 예배 스레드에는 ⚠️가 달려요`);
}

export function planYearUnknownItem(): OpsItem {
  return item('plan-year-unknown', 'plan-year', '', PLAN_OPS_SUNDAY_DATE, '· 연간계획 연도를 정하지 못함: 날짜가 있는 행이 없거나 두 연도의 행 수가 같아요. 리마인드·주간 브리핑·스레드 채우기가 모두 꺼져 있어요');
}

/** A row belongs to the plan year when it starts in it; an undated row (월/주차 only) always does. */
function inPlanYear(row: PlanRow, planYear: number): boolean {
  return !row.startDate || Number(row.startDate.slice(0, 4)) === planYear;
}

/**
 * The plan-year rows a person has to look at: 발송시각 `확인 필요(...)`,
 * 리마인드/발송시각 that the reminder cron rejects as malformed, and 비고 `확인 필요`.
 * The key is the source line (원본행, else the record id), so copies of one
 * line are one item.
 */
export function sheetRowItems(rows: readonly PlanRow[], planYear: number): OpsItem[] {
  const items: OpsItem[] = [];
  for (const row of rows) {
    if (!inPlanYear(row, planYear)) continue;
    const key = row.sourceRow ? `원본행:${row.sourceRow}` : `id:${row.id}`;
    const title = quote(row.title);
    const offsets = splitList(row.reminders);
    const times = splitList(row.sendTimes);

    if (times.length > 0 && offsets.length !== times.length) {
      items.push(item('plan-malformed', key, `${row.reminders}→${row.sendTimes}`, PLAN_OPS_SUNDAY_DATE,
        `· 리마인드 ${offsets.length}개와 발송시각 ${times.length}개가 짝이 맞지 않아 보내지 않음: ${title}`));
    } else {
      times.forEach((time, index) => {
        const offset = normalizeOffset(offsets[index]);
        if (time.startsWith(UNRESOLVED)) {
          items.push(item('plan-unresolved-time', key, `${offset}|${time}`, PLAN_OPS_SUNDAY_DATE,
            `· 발송시각 확인 필요: ${title} ${offset} — ${safeText(time)}`));
        } else if (!parseKst(time)) {
          items.push(item('plan-malformed', key, `${offset}|${time}`, PLAN_OPS_SUNDAY_DATE,
            `· 발송시각 형식이 yyyy-mm-dd hh:mm가 아니라 보내지 않음: ${title} ${offset} — ${safeText(time)}`));
        }
      });
    }

    if (row.note.includes(UNRESOLVED)) {
      items.push(item('plan-note', key, row.note, PLAN_OPS_SUNDAY_DATE, `· 비고 확인 필요: ${title} — ${safeText(row.note)}`));
    }
  }
  return items;
}

// ---------------------------------------------------------------- message

/** Drops repeats of one (sunday_date, type) and puts deliveries first, then sheet problems, each in input order. */
export function orderItems(items: readonly OpsItem[]): OpsItem[] {
  const unique = new Map<string, OpsItem>();
  for (const entry of items) {
    const key = `${entry.sundayDate}|${entry.type}`;
    if (!unique.has(key)) unique.set(key, entry);
  }
  return [...unique.values()]
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => KIND_ORDER.indexOf(a.entry.kind) - KIND_ORDER.indexOf(b.entry.kind) || a.index - b.index)
    .map(({ entry }) => entry);
}

function header(now: Date): string {
  return `🛠️ 연간계획 운영 알림 ${dayLabel(toKstText(now).slice(0, 10))}`;
}

function renderLine(entry: OpsItem): string {
  return clampLine(neutralizeMassMentions(entry.line));
}

/** The message for `items`, with `omitted` more counted as `…외 N건`. */
export function composeOpsMessage(now: Date, items: readonly OpsItem[], omitted: number): string {
  const lines = [header(now), ...items.map(renderLine)];
  if (omitted > 0) lines.push(`…외 ${omitted}건`);
  return lines.join('\n');
}

/**
 * How many of `items`, from the front, fit in one message with room left for
 * a `…외 N건` line. At least one always fits: every line is clamped.
 */
export function fitOpsItems(now: Date, items: readonly OpsItem[], limit = OPS_MESSAGE_LIMIT): number {
  let length = header(now).length;
  let kept = 0;
  for (const entry of items) {
    const next = length + 1 + renderLine(entry).length;
    if (next > limit - MORE_LINE_RESERVE && kept > 0) break;
    length = next;
    kept += 1;
  }
  return kept;
}
