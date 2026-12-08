import { extractWorshipData } from '@/lib/discord-parser';
import { isOwnBotAuthor, isPlanTemplateMessage } from '@/lib/discord-sync/bot-template-message';
import { PROCESSED_REACTIONS } from '@/lib/discord-sync/cron-state';
import {
  THREAD_MESSAGE_PAGE_SIZE,
  editThreadMessage,
  getOwnBotUserId,
  getThreadMessages,
  removeOwnMessageReaction,
  sendChannelMessage,
  type DiscordMessage,
} from '@/lib/discord-sync/discord-client';
import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import {
  EMPTY_THREAD,
  isPlanCommentMessage,
  renderPlanPrefill,
  type HumanKeys,
  type PlanLoad,
  type PrefillPreview,
  type ThreadContext,
} from '@/lib/annual-plan/plan';

export type SlotResult = 'sent' | 'edited' | 'skipped';

export interface SlotOutcome {
  result: SlotResult;
  messageId: string | null;
}

export interface PrefillResult {
  template: SlotOutcome;
  comment: SlotOutcome;
  /** True when an already-parsed template got new values and was handed back to parse-comments. */
  reparse: boolean;
  /** The template now carries 말씀/제목 values parse-comments has not written yet. */
  sheetPending: boolean;
  preview: PrefillPreview;
}

/** Which of 말씀/제목 a person already typed in the thread. Those keys are theirs; the bot leaves them out. */
export function findHumanKeys(messages: readonly DiscordMessage[]): HumanKeys {
  const keys: HumanKeys = { scripture: false, title: false };
  for (const message of messages) {
    if (message.author.bot) continue;
    const data = extractWorshipData(message.content);
    if (data?.scripture) keys.scripture = true;
    if (data?.title) keys.title = true;
  }
  return keys;
}

function findOwnBotMessage(
  messages: readonly DiscordMessage[],
  ownBotId: string | null,
  matches: (content: string) => boolean,
): DiscordMessage | null {
  return messages.find((message) => isOwnBotAuthor(message.author, ownBotId) && matches(message.content)) ?? null;
}

export function readThreadContext(messages: readonly DiscordMessage[] | null, ownBotId: string | null): ThreadContext {
  if (!messages) return EMPTY_THREAD;
  return {
    human: findHumanKeys(messages),
    hasTemplate: findOwnBotMessage(messages, ownBotId, isPlanTemplateMessage) !== null,
    historyTruncated: messages.length >= THREAD_MESSAGE_PAGE_SIZE,
  };
}

/** Renders what prefill would post, without writing anything. `messages` is null for a thread that does not exist yet. */
export function previewPrefill(
  sundayIso: string,
  plan: PlanLoad,
  messages: readonly DiscordMessage[] | null,
  ownBotId: string | null,
): PrefillPreview {
  return renderPlanPrefill(sundayIso, plan, readThreadContext(messages, ownBotId));
}

async function upsertSlot(threadId: string, existing: DiscordMessage | null, content: string): Promise<SlotOutcome> {
  if (!existing) {
    const sent = await sendChannelMessage(threadId, content);
    return { result: 'sent', messageId: sent.id };
  }
  if (existing.content.trim() === content.trim()) {
    return { result: 'skipped', messageId: existing.id };
  }
  await editThreadMessage(threadId, existing.id, content);
  return { result: 'edited', messageId: existing.id };
}

function ownProcessedReactions(message: DiscordMessage): string[] {
  return (message.reactions ?? [])
    .filter(
      (reaction) =>
        reaction.me === true &&
        PROCESSED_REACTIONS.includes(reaction.emoji?.name as (typeof PROCESSED_REACTIONS)[number]),
    )
    .map((reaction) => reaction.emoji?.name as string);
}

/**
 * True when a key the new template still carries gets a different value. A
 * template that only lost a key (a person typed it) re-parses to the same
 * values, so it is not worth re-parsing over a value fixed in the sheet by hand.
 */
export function templateValuesChanged(previous: string, next: string): boolean {
  const before = extractWorshipData(previous) ?? {};
  const after = extractWorshipData(next) ?? {};
  return (
    (after.scripture !== undefined && after.scripture !== before.scripture) ||
    (after.title !== undefined && after.title !== before.title)
  );
}

/**
 * parse-comments skips any message carrying the bot's own ✅/☑️, so a template
 * with new values would never reach the DB sheet. Dropping those reactions
 * hands it back to parse-comments, which stays the one writer of the sheet.
 *
 * The reactions go first, the edit second. If removing them fails, the
 * template keeps its old text, so the next run sees the difference and tries
 * again. The other order left new text under an old ✅ that no rerun touched.
 */
async function upsertTemplate(
  threadId: string,
  existing: DiscordMessage | null,
  content: string,
): Promise<{ outcome: SlotOutcome; reparse: boolean; sheetPending: boolean }> {
  if (!existing) {
    return { outcome: await upsertSlot(threadId, existing, content), reparse: false, sheetPending: true };
  }
  if (existing.content.trim() === content.trim()) {
    return { outcome: await upsertSlot(threadId, existing, content), reparse: false, sheetPending: false };
  }

  const valuesChanged = templateValuesChanged(existing.content, content);
  const reactions = valuesChanged ? ownProcessedReactions(existing) : [];
  for (const emoji of reactions) {
    await removeOwnMessageReaction(threadId, existing.id, emoji);
  }
  return {
    outcome: await upsertSlot(threadId, existing, content),
    reparse: reactions.length > 0,
    sheetPending: valuesChanged,
  };
}

/**
 * Brings one thread's two bot messages (`말씀:/제목:` template and the ✅/❓/⚠️
 * comment) in line with the annual plan. Safe to run any number of times: each
 * slot is found by its prefix and sent once, then only edited or left alone.
 */
export async function prefillAnnualPlan(
  threadId: string,
  sundayIso: string,
  plan?: PlanLoad,
): Promise<PrefillResult> {
  const [loaded, messages, ownBotId] = await Promise.all([
    plan ?? loadAnnualPlan(),
    getThreadMessages(threadId),
    getOwnBotUserId(),
  ]);
  const preview = previewPrefill(sundayIso, loaded, messages, ownBotId);

  const existingTemplate = findOwnBotMessage(messages, ownBotId, isPlanTemplateMessage);
  let template: SlotOutcome = { result: 'skipped', messageId: existingTemplate?.id ?? null };
  let reparse = false;
  let sheetPending = false;
  if (preview.template) {
    ({ outcome: template, reparse, sheetPending } = await upsertTemplate(threadId, existingTemplate, preview.template));
  }

  const existingComment = findOwnBotMessage(messages, ownBotId, isPlanCommentMessage);
  // A sheet outage should not wipe a comment an earlier run filled in correctly.
  const keepEarlierComment = !loaded.ok && existingComment !== null && !existingComment.content.startsWith('⚠️');
  const comment = keepEarlierComment
    ? { result: 'skipped' as const, messageId: existingComment.id }
    : await upsertSlot(threadId, existingComment, preview.comment);

  return { template, comment, reparse, sheetPending, preview };
}
