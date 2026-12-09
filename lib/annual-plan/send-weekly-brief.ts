import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import { planYear, type PlanLoad, type PlanReadErrorKind } from '@/lib/annual-plan/plan';
import { toKstText, toYYMMDD } from '@/lib/annual-plan/reminders';
import { PLAN_WEEKLY_BRIEF_TYPE, briefWeekFor, renderWeeklyBrief } from '@/lib/annual-plan/weekly-brief';
import { sendChannelMessage } from '@/lib/discord-sync/discord-client';
import { isDiscordRefusal } from '@/lib/discord-sync/discord-errors';
import {
  claimWorshipPrepNotificationWithStore,
  markWorshipPrepNotificationFailedWithStore,
  markWorshipPrepNotificationSentWithStore,
  tursoNotificationStore,
  type WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';

const LOG_PREFIX = '[cron/send-plan-weekly-brief]';

export type BriefSkipReason = 'missing-config' | 'plan-year-unknown' | 'out-of-plan-year' | 'no-items';

export type BriefOutcome =
  | 'would-send'
  | 'sent'
  /** Discord took the message but marking it sent failed; the row stays `pending`, so it is never sent again. */
  | 'sent-unrecorded'
  | 'failed'
  /**
   * The send failed and so did marking it failed: the row stays `pending`, so a
   * manual rerun skips it. Someone has to set the row to `failed` (or delete it) first.
   */
  | 'failed-unrecorded'
  /**
   * The send timed out or the connection dropped, so Discord may have posted it.
   * The row stays `pending`, a rerun skips it, and the ops alert reports it after an hour.
   */
  | 'unknown-send'
  | 'already-sent'
  /** An earlier run claimed it and never recorded the result. It may have gone out, so it is not sent again. */
  | 'pending'
  | 'recent-pending'
  | 'lost-race';

export interface BriefRunResult {
  success: boolean;
  dryRun: boolean;
  /** KST `yyyy-mm-dd hh:mm` the run picked the week from. */
  now: string;
  skipReason: BriefSkipReason | null;
  planError: PlanReadErrorKind | null;
  planYear: number | null;
  week: { monday: string; sunday: string };
  type: string;
  /** YYMMDD of the week's Sunday, the dedupe key with `type`. */
  sundayDate: string;
  /** Every entry in the week, including any the 2000-character limit folded into `…외 N건`. */
  itemCount: number;
  rowIds: string[];
  text: string | null;
  outcome: BriefOutcome | null;
  messageId: string | null;
  attempts: number | null;
  error: string | null;
}

export interface BriefRunDeps {
  loadPlan: (env: Partial<Record<string, string | undefined>>) => Promise<PlanLoad>;
  send: (channelId: string, content: string) => Promise<{ id: string }>;
  store: WorshipPrepNotificationStateStore;
}

const defaultDeps: BriefRunDeps = {
  loadPlan: loadAnnualPlan,
  send: (channelId, content) => sendChannelMessage(channelId, content),
  store: tursoNotificationStore,
};

export interface BriefRunInput {
  now: Date;
  dryRun: boolean;
  env?: Partial<Record<string, string | undefined>>;
  deps?: Partial<BriefRunDeps>;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

type Delivery = Pick<BriefRunResult, 'outcome' | 'messageId' | 'attempts' | 'error'>;

/**
 * Same rules as the reminder cron: a `pending` row is skipped however old it
 * is (it may already be out), a send Discord refused (4xx/5xx) is recorded
 * `failed`, and a send that timed out or whose `markSent` fails stays `pending`
 * so nothing posts it twice. A `failed`
 * row is claimed again by the next run, which for a weekly cron means a manual
 * call of the same URL.
 */
async function deliver(text: string, sundayDate: string, channelId: string, now: Date, deps: BriefRunDeps): Promise<Delivery> {
  const none = { messageId: null, attempts: null, error: null };
  const existing = await deps.store.get(sundayDate, PLAN_WEEKLY_BRIEF_TYPE);
  if (existing?.status === 'sent') return { ...none, outcome: 'already-sent', messageId: existing.messageId, attempts: existing.attempts };
  if (existing?.status === 'pending') return { ...none, outcome: 'pending', attempts: existing.attempts };

  const claim = await claimWorshipPrepNotificationWithStore(deps.store, sundayDate, channelId, PLAN_WEEKLY_BRIEF_TYPE, now);
  if (!claim.claimed || !claim.record) {
    return { ...none, outcome: claim.reason === 'claimed' ? 'lost-race' : claim.reason, attempts: claim.record?.attempts ?? null };
  }

  const reference = { id: claim.record.id, attempts: claim.record.attempts, lastAttemptAt: claim.record.lastAttemptAt ?? now };
  let messageId: string;
  try {
    messageId = (await deps.send(channelId, text)).id;
  } catch (error) {
    if (!isDiscordRefusal(error)) {
      console.error(`${LOG_PREFIX} send outcome unknown`, sundayDate, toMessage(error));
      return { ...none, outcome: 'unknown-send', attempts: reference.attempts, error: toMessage(error) };
    }
    console.error(`${LOG_PREFIX} send failed`, sundayDate, toMessage(error));
    try {
      await markWorshipPrepNotificationFailedWithStore(deps.store, reference, now);
    } catch (markError) {
      console.error(`${LOG_PREFIX} send failed and not recorded`, sundayDate, toMessage(markError));
      return { ...none, outcome: 'failed-unrecorded', attempts: reference.attempts, error: `${toMessage(error)}; ${toMessage(markError)}` };
    }
    return { ...none, outcome: 'failed', attempts: reference.attempts, error: toMessage(error) };
  }

  try {
    await markWorshipPrepNotificationSentWithStore(deps.store, reference, messageId, now);
    return { ...none, outcome: 'sent', messageId, attempts: reference.attempts };
  } catch (error) {
    console.error(`${LOG_PREFIX} sent but not recorded`, sundayDate, messageId, toMessage(error));
    return { outcome: 'sent-unrecorded', messageId, attempts: reference.attempts, error: toMessage(error) };
  }
}

/**
 * Posts next week's plan entries to 🌏-청년공동체 once per week. Off (sends and
 * writes nothing) without GOOGLE_PLAN_SHEET_ID or DISCORD_COMMUNITY_CHANNEL_ID,
 * when the plan's year cannot be told, or when the week's Sunday is outside it.
 * A dry run renders the message without touching Discord or the DB.
 */
export async function runPlanWeeklyBrief({ now, dryRun, env = process.env, deps: overrides = {} }: BriefRunInput): Promise<BriefRunResult> {
  const deps = { ...defaultDeps, ...overrides };
  const week = briefWeekFor(now);
  const result: BriefRunResult = {
    success: true,
    dryRun,
    now: toKstText(now),
    skipReason: null,
    planError: null,
    planYear: null,
    week: { monday: week.monday, sunday: week.sunday },
    type: PLAN_WEEKLY_BRIEF_TYPE,
    sundayDate: toYYMMDD(week.sunday),
    itemCount: 0,
    rowIds: [],
    text: null,
    outcome: null,
    messageId: null,
    attempts: null,
    error: null,
  };

  const channelId = env.DISCORD_COMMUNITY_CHANNEL_ID?.trim();
  if (!env.GOOGLE_PLAN_SHEET_ID?.trim() || !channelId) {
    console.log(`${LOG_PREFIX} off: GOOGLE_PLAN_SHEET_ID or DISCORD_COMMUNITY_CHANNEL_ID is not set`);
    return { ...result, skipReason: 'missing-config' };
  }

  const plan = await deps.loadPlan(env);
  if (!plan.ok) {
    console.error(`${LOG_PREFIX} annual plan unavailable: ${plan.error.kind}`);
    if (plan.error.kind === 'missing-config') return { ...result, skipReason: 'missing-config' };
    return { ...result, success: false, planError: plan.error.kind };
  }

  const year = planYear(plan.rows);
  if (year === null) {
    console.log(`${LOG_PREFIX} off: plan year unknown`);
    return { ...result, skipReason: 'plan-year-unknown' };
  }
  result.planYear = year;
  // The week belongs to the year of its Sunday, as in prefill: 12/28~1/3 is a 2027 week.
  if (Number(week.sunday.slice(0, 4)) !== year) {
    console.log(`${LOG_PREFIX} skip: week of ${week.sunday} is outside plan year ${year}`);
    return { ...result, skipReason: 'out-of-plan-year' };
  }

  const brief = renderWeeklyBrief(plan.rows, week);
  result.itemCount = brief.items.length;
  result.rowIds = brief.items.flatMap((item) => item.rowIds);
  result.text = brief.text;
  if (!brief.text) return { ...result, skipReason: 'no-items' };
  if (dryRun) return { ...result, outcome: 'would-send' };

  let delivery: Delivery;
  try {
    delivery = await deliver(brief.text, result.sundayDate, channelId, now, deps);
  } catch (error) {
    // A DB read or claim failure: nothing was sent and nothing recorded.
    console.error(`${LOG_PREFIX} brief state unavailable`, result.sundayDate, toMessage(error));
    delivery = { outcome: 'failed', messageId: null, attempts: null, error: toMessage(error) };
  }

  return {
    ...result,
    ...delivery,
    success: !(['failed', 'failed-unrecorded', 'sent-unrecorded', 'unknown-send'] as const).some((bad) => delivery.outcome === bad),
  };
}
