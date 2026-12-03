import { z } from 'zod';
import { MAX_CHUNK_COUNT } from '@/lib/meetings/audio-chunks';
import { isMeetingAudioKey } from '@/lib/meetings/audio-keys';
import { requireMeetingStorageConfig } from '@/lib/meetings/config';
import { MeetingRequestError, meetingErrorResponse, meetingOk, parseMeetingBody } from '@/lib/meetings/errors';
import { deleteMeetingAudio } from '@/lib/meetings/r2';

const bodySchema = z.object({
  keys: z.array(z.string()).min(1).max(MAX_CHUNK_COUNT),
});

export async function POST(request: Request) {
  try {
    const { keys } = await parseMeetingBody(request, bodySchema);
    if (!keys.every(isMeetingAudioKey)) {
      throw new MeetingRequestError('회의 녹음 조각(meeting-audio/)만 지울 수 있어요.');
    }

    const storage = requireMeetingStorageConfig();
    const results = await Promise.allSettled(keys.map((key) => deleteMeetingAudio(storage, key)));
    const failed = results.filter((result) => result.status === 'rejected').length;

    return meetingOk({ deleted: keys.length - failed, failed });
  } catch (error) {
    return meetingErrorResponse(error, '녹음 조각을 지우지 못했어요.');
  }
}
