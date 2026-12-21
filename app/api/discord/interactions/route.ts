import { NextRequest, NextResponse, after } from 'next/server';
import { expireWorshipPrepSundayDate } from '@/lib/cache/invalidation';
import { addMessageReaction, getChannel } from '@/lib/discord-sync/discord-client';
import { verifyDiscordInteraction } from '@/lib/discord-sync/interaction-verify';
import { parseWorshipThreadName } from '@/lib/discord-sync/cron-state';
import { updateRoleSelectionInSheet } from '@/lib/discord-sync/google-sheets';
import { checkAndSendWorshipPrepReadyNotification } from '@/lib/discord-sync/worship-prep-notifications';
import { handleMeetingCommand } from '@/lib/meetings/commands';
import { handleAnnualPlanCommand } from '@/lib/annual-plan/command';

// /회의요약 keeps working in after() until the summary is posted. Hobby allows at most 300 seconds;
// lib/meetings/summary-job.ts splits that into work, cleanup and a final Discord edit.
export const maxDuration = 300;

const DISCORD_PING = 1;
const APPLICATION_COMMAND = 2;
const MESSAGE_COMPONENT = 3;
const PONG = 1;
const CHANNEL_MESSAGE_WITH_SOURCE = 4;
const UPDATE_MESSAGE = 7;

function roleLabel(customId: string): string {
  if (customId === 'preacher-select') return '설교자';
  if (customId === 'leader-select') return '인도자';
  if (customId === 'worship-leader-select') return '찬양 인도자';
  return '선택';
}

function isSupportedCustomId(customId: string): boolean {
  return customId === 'preacher-select' || customId === 'leader-select' || customId === 'worship-leader-select';
}

interface DiscordInteractionData {
  name?: string;
  options?: Array<{ name: string; value?: unknown }>;
  custom_id?: string;
  values?: string[];
}

interface DiscordInteraction {
  id: string;
  type: number;
  application_id?: string;
  token?: string;
  channel_id?: string;
  channel?: {
    id?: string;
    name?: string;
    parent_id?: string;
  };
  message?: {
    id?: string;
    channel_id?: string;
  };
  data?: DiscordInteractionData;
}

function invalidRequestResponse() {
  return NextResponse.json({ error: 'Invalid request signature' }, { status: 401 });
}

async function getInteractionThreadName(interaction: DiscordInteraction): Promise<string | null> {
  if (interaction.channel?.name) {
    return interaction.channel.name;
  }

  const channelId = interaction.channel_id ?? interaction.message?.channel_id;
  if (!channelId) {
    return null;
  }

  const channel = await getChannel(channelId);
  return channel.name ?? null;
}

async function safelyCheckWorshipPrepReadyNotification(input: { sundayDate: string; origin?: string }) {
  try {
    const result = await checkAndSendWorshipPrepReadyNotification(input);
    if (!result.success) console.error('[checkAndSendWorshipPrepReadyNotification]', result.error ?? result.status);
  } catch (error) {
    console.error('[checkAndSendWorshipPrepReadyNotification]', error);
  }
}

export async function POST(request: NextRequest) {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');

  if (!signature || !timestamp) {
    return invalidRequestResponse();
  }

  const body = await request.text();
  const isValid = await verifyDiscordInteraction(body, signature, timestamp);
  if (!isValid) {
    return invalidRequestResponse();
  }

  const interaction = JSON.parse(body) as DiscordInteraction;

  if (interaction.type === DISCORD_PING) {
    return NextResponse.json({ type: PONG });
  }

  if (interaction.type === APPLICATION_COMMAND) {
    const planReply = await handleAnnualPlanCommand(interaction, (task) => after(task));
    if (planReply) {
      return NextResponse.json(planReply);
    }

    const reply = handleMeetingCommand(interaction, (task) => after(task));
    if (reply) {
      return NextResponse.json(reply);
    }
  }

  if (interaction.type === MESSAGE_COMPONENT) {
    const customId = interaction.data?.custom_id;
    const selectedValue = interaction.data?.values?.[0];

    if (!customId || !isSupportedCustomId(customId)) {
      return NextResponse.json({
        type: CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: '처리할 수 없는 요청입니다.',
          flags: 64,
        },
      });
    }

    if (!selectedValue) {
      return NextResponse.json({
        type: UPDATE_MESSAGE,
        data: {
          content: `${roleLabel(customId)}: 선택 없음`,
        },
      });
    }

    const threadName = await getInteractionThreadName(interaction);
    const sundayDate = threadName ? parseWorshipThreadName(threadName) : null;
    if (!sundayDate) {
      return NextResponse.json({
        type: CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: '예배 준비 스레드 정보를 찾을 수 없습니다.',
          flags: 64,
        },
      });
    }

    try {
      await updateRoleSelectionInSheet(customId, selectedValue, sundayDate);
      expireWorshipPrepSundayDate(sundayDate);
    } catch (error) {
      return NextResponse.json({
        type: CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: error instanceof Error ? error.message : '구글시트 업데이트 중 오류가 발생했습니다.',
          flags: 64,
        },
      });
    }
    after(() => safelyCheckWorshipPrepReadyNotification({ sundayDate, origin: new URL(request.url).origin }));

    const channelId = interaction.channel_id ?? interaction.message?.channel_id;
    const messageId = interaction.message?.id;
    if (channelId && messageId) {
      try {
        await addMessageReaction(channelId, messageId, '✅');
      } catch {}
    }

    return NextResponse.json({
      type: UPDATE_MESSAGE,
      data: {
        content: `${roleLabel(customId)}: ${selectedValue}`,
      },
    });
  }

  return NextResponse.json({
    type: CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: '지원하지 않는 요청입니다.',
      flags: 64,
    },
  });
}
