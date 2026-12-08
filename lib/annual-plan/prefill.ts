import { extractWorshipData } from '@/lib/discord-parser';
import { isPlanTemplateMessage } from '@/lib/discord-sync/bot-template-message';
import { PROCESSED_REACTIONS } from '@/lib/discord-sync/cron-state';
import {
  editThreadMessage,
  getThreadMessages,
  removeOwnMessageReaction,
  sendChannelMessage,
  type DiscordMessage,
} from '@/lib/discord-sync/discord-client';
import { loadAnnualPlan } from '@/lib/annual-plan/sheet';
import {
  isPlanCommentMessage,
  renderPlanPrefill,
  type HumanKeys,
  type PlanLoad,
  type PrefillPreview,
} from '@/lib/annual-plan/plan';

export type SlotResult = 'sent' | 'edited' | 'skipped';

export interface SlotOutcome {
  result: SlotResult;
  messageId: string | null;
}

export interface PrefillResult {
  template: SlotOutcome;
  comment: SlotOutcome;
  /** True when an already-parsed template was edited and handed back to parse-comments. */
  reparse: boolean;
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

function findBotMessage(messages: readonly DiscordMessage[], matches: (content: string) => boolean): DiscordMessage | null {
  return messages.find((message) => message.author.bot && matches(message.content)) ?? null;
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

/**
 * parse-comments skips any message carrying the bot's own ✅/☑️, so an edited
 * template would never reach the DB sheet. Dropping those reactions hands it
 * back to parse-comments, which stays the one writer of the sheet. The template
 * never holds a key a person typed, so the re-parse cannot overwrite them.
 */
async function releaseForReparse(threadId: string, message: DiscordMessage): Promise<boolean> {
  const own = (message.reactions ?? []).filter(
    (reaction) =>
      reaction.me === true &&
      PROCESSED_REACTIONS.includes(reaction.emoji?.name as (typeof PROCESSED_REACTIONS)[number]),
  );
  for (const reaction of own) {
    await removeOwnMessageReaction(threadId, message.id, reaction.emoji?.name as string);
  }
  return own.length > 0;
}

/** Renders what prefill would post, without writing anything. `messages` is null for a thread that does not exist yet. */
export function previewPrefill(sundayIso: string, plan: PlanLoad, messages: readonly DiscordMessage[] | null): PrefillPreview {
  return renderPlanPrefill(sundayIso, plan, findHumanKeys(messages ?? []));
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
  const [loaded, messages] = await Promise.all([plan ?? loadAnnualPlan(), getThreadMessages(threadId)]);
  const preview = previewPrefill(sundayIso, loaded, messages);

  const existingTemplate = findBotMessage(messages, isPlanTemplateMessage);
  let template: SlotOutcome = { result: 'skipped', messageId: existingTemplate?.id ?? null };
  let reparse = false;
  if (preview.template) {
    template = await upsertSlot(threadId, existingTemplate, preview.template);
    if (template.result === 'edited' && existingTemplate) {
      reparse = await releaseForReparse(threadId, existingTemplate);
    }
  }

  const existingComment = findBotMessage(messages, isPlanCommentMessage);
  // A sheet outage should not wipe a comment an earlier run filled in correctly.
  const keepEarlierComment = !loaded.ok && existingComment !== null && !existingComment.content.startsWith('⚠️');
  const comment = keepEarlierComment
    ? { result: 'skipped' as const, messageId: existingComment.id }
    : await upsertSlot(threadId, existingComment, preview.comment);

  return { template, comment, reparse, preview };
}
