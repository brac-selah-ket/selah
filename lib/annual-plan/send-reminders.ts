import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import { planYear, type PlanLoad, type PlanReadErrorKind } from '@/lib/annual-plan/plan';
import { REMINDER_MAX_ATTEMPTS, planReminders, toKstText, type PlanReminder } from '@/lib/annual-plan/reminders';
import { sendChannelMessage } from '@/lib/discord-sync/discord-client';
import { isDiscordRefusal } from '@/lib/discord-sync/discord-errors';
import {
  claimWorshipPrepNotificationWithStore,
  markWorshipPrepNotificationFailedWithStore,
  markWorshipPrepNotificationSentWithStore,
  tursoNotificationStore,
  type WorshipPrepNotificationStateStore,
} from '@/lib/discord-sync/worship-prep-notification-state';

const LOG_PREFIX = '[cron/send-plan-reminders]';

export type ReminderRunSkipReason = 'missing-config' | 'plan-year-unknown';

export type ReminderOutcome =
  | 'would-send'
  | 'sent'
  /** Discord took the message but marking it sent failed; the row stays `pending`, so it is never sent again. */
  | 'sent-unrecorded'
  | 'failed'
  /**
   * The send timed out or the connection dropped, so Discord may have posted it.
   * The row stays `pending`, the next run skips it, and the ops alert reports it after an hour.
   */
  | 'unknown-send'
  | 'already-sent'
  /** An earlier run claimed it and never recorded the result. It may have gone out, so it is not sent again. */
  | 'pending'
  | 'recent-pending'
  | 'lost-race'
  | 'max-attempts';

export interface ReminderItem extends PlanReminder {
  outcome: ReminderOutcome;
  messageId: string | null;
  attempts: number | null;
  error: string | null;
}

export interface ReminderRunResult {
  success: boolean;
  dryRun: boolean;
  /** KST `yyyy-mm-dd hh:mm` the run judged due times against. */
  now: string;
  skipReason: ReminderRunSkipReason | null;
  planError: PlanReadErrorKind | null;
  planYear: number | null;
  counts: {
    due: number;
    sent: number;
    /** Sent, but the DB still says `pending`. */
    unrecorded: number;
    failed: number;
    /** Sends that may or may not have gone out; left `pending`. */
    unknown: number;
    skipped: number;
    unresolved: number;
    malformed: number;
    outOfYear: number;
  };
  items: ReminderItem[];
}

export interface ReminderRunDeps {
  loadPlan: (env: Partial<Record<string, string | undefined>>) => Promise<PlanLoad>;
  send: (channelId: string, content: string, options: { roleIds?: readonly string[] }) => Promise<{ id: string }>;
  store: WorshipPrepNotificationStateStore;
}

const defaultDeps: ReminderRunDeps = {
  loadPlan: loadAnnualPlan,
  send: sendChannelMessage,
  store: tursoNotificationStore,
};

export interface ReminderRunInput {
  now: Date;
  dryRun: boolean;
  env?: Partial<Record<string, string | undefined>>;
  deps?: Partial<ReminderRunDeps>;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

function emptyResult(now: Date, dryRun: boolean): ReminderRunResult {
  return {
    success: true,
    dryRun,
    now: toKstText(now),
    skipReason: null,
    planError: null,
    planYear: null,
    counts: { due: 0, sent: 0, unrecorded: 0, failed: 0, unknown: 0, skipped: 0, unresolved: 0, malformed: 0, outOfYear: 0 },
    items: [],
  };
}

async function sendOne(
  reminder: PlanReminder,
  channelId: string,
  roleId: string | null,
  now: Date,
  deps: ReminderRunDeps,
): Promise<ReminderItem> {
  const item = (outcome: ReminderOutcome, extra: Partial<ReminderItem> = {}): ReminderItem => ({
    ...reminder,
    outcome,
    messageId: null,
    attempts: null,
    error: null,
    ...extra,
  });

  // Unlike ppt_ready, a pending row is never reclaimed however old it is: a run
  // that died between the send and markSent, or a send that timed out, may
  // already have posted, and a reminder missed once beats one posted twice. The
  // ops alert reports pending rows older than an hour alongside failed ones.
  const existing = await deps.store.get(reminder.sundayDate, reminder.type);
  if (existing?.status === 'sent') return item('already-sent', { attempts: existing.attempts });
  if (existing?.status === 'pending') return item('pending', { attempts: existing.attempts });
  if (existing && existing.attempts >= REMINDER_MAX_ATTEMPTS) {
    return item('max-attempts', { attempts: existing.attempts });
  }

  const claim = await claimWorshipPrepNotificationWithStore(deps.store, reminder.sundayDate, channelId, reminder.type, now);
  if (!claim.claimed || !claim.record) {
    const reason = claim.reason === 'claimed' ? 'lost-race' : claim.reason;
    return item(reason, { attempts: claim.record?.attempts ?? null });
  }

  const reference = {
    id: claim.record.id,
    attempts: claim.record.attempts,
    lastAttemptAt: claim.record.lastAttemptAt ?? now,
  };
  let messageId: string;
  try {
    const roleIds = reminder.mention && roleId ? [roleId] : [];
    messageId = (await deps.send(channelId, reminder.text, { roleIds })).id;
  } catch (error) {
    if (!isDiscordRefusal(error)) {
      // Discord may have the message. Marking it failed would let the next run post it again.
      console.error(`${LOG_PREFIX} send outcome unknown`, reminder.type, toMessage(error));
      return item('unknown-send', { attempts: reference.attempts, error: toMessage(error) });
    }
    console.error(`${LOG_PREFIX} send failed`, reminder.type, toMessage(error));
    await markWorshipPrepNotificationFailedWithStore(deps.store, reference, now);
    return item('failed', { attempts: reference.attempts, error: toMessage(error) });
  }

  try {
    await markWorshipPrepNotificationSentWithStore(deps.store, reference, messageId, now);
    return item('sent', { messageId, attempts: reference.attempts });
  } catch (error) {
    // The message is out. Marking it failed would let the next run post it again.
    console.error(`${LOG_PREFIX} sent but not recorded`, reminder.type, messageId, toMessage(error));
    return item('sent-unrecorded', { messageId, attempts: reference.attempts, error: toMessage(error) });
  }
}

/**
 * Sends every annual-plan reminder due at `now` to 🌏-청년공동체, at most once
 * each. Off (sends and writes nothing) without GOOGLE_PLAN_SHEET_ID or
 * DISCORD_COMMUNITY_CHANNEL_ID, or when the plan's year cannot be told. A dry
 * run renders the list without touching Discord or the DB.
 */
export async function runPlanReminders({ now, dryRun, env = process.env, deps: overrides = {} }: ReminderRunInput): Promise<ReminderRunResult> {
  const deps = { ...defaultDeps, ...overrides };
  const result = emptyResult(now, dryRun);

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

  const scheduled = plan.rows.filter((row) => row.sendTimes);
  if (scheduled.length > 0 && scheduled.every((row) => !row.sourceRow)) {
    console.warn(`${LOG_PREFIX} 원본행 is empty on every scheduled row; reminders are grouped per record, not per source line`);
  }

  const roleId = env.DISCORD_PLAN_REMINDER_ROLE_ID?.trim() || null;
  const planned = planReminders({ rows: plan.rows, planYear: year, now, roleId });
  result.planYear = year;
  result.counts.due = planned.due.length;
  result.counts.unresolved = planned.unresolved;
  result.counts.malformed = planned.malformed;
  result.counts.outOfYear = planned.outOfYear;

  if (dryRun) {
    result.items = planned.due.map((reminder) => ({
      ...reminder,
      outcome: 'would-send',
      messageId: null,
      attempts: null,
      error: null,
    }));
    return result;
  }

  for (const reminder of planned.due) {
    let item: ReminderItem;
    try {
      item = await sendOne(reminder, channelId, roleId, now, deps);
    } catch (error) {
      // A DB read or claim failure: nothing was sent, and the next run inside the grace window tries again.
      console.error(`${LOG_PREFIX} reminder state unavailable`, reminder.type, toMessage(error));
      item = { ...reminder, outcome: 'failed', messageId: null, attempts: null, error: toMessage(error) };
    }
    result.items.push(item);
    if (item.outcome === 'sent') result.counts.sent += 1;
    else if (item.outcome === 'sent-unrecorded') result.counts.unrecorded += 1;
    else if (item.outcome === 'failed') result.counts.failed += 1;
    else if (item.outcome === 'unknown-send') result.counts.unknown += 1;
    else result.counts.skipped += 1;
  }

  result.success = result.counts.failed === 0 && result.counts.unrecorded === 0 && result.counts.unknown === 0;
  return result;
}
