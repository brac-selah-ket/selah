import { sendChannelMessage } from '@/lib/discord-sync/discord-client';
import { requireMeetingChannelId } from '@/lib/meetings/config';
import { meetingErrorResponse, meetingOk } from '@/lib/meetings/errors';
import { MEETING_NOTICE_MESSAGE } from '@/lib/meetings/summary';

export async function POST() {
  try {
    const channelId = requireMeetingChannelId();
    const message = await sendChannelMessage(channelId, MEETING_NOTICE_MESSAGE);
    return meetingOk({ messageId: message.id });
  } catch (error) {
    return meetingErrorResponse(error, '회의 시작 안내를 Discord에 올리지 못했어요.');
  }
}
