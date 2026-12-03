import { z } from 'zod';
import { MAX_CHUNK_COUNT } from '@/lib/meetings/audio-chunks';
import { createMeetingId, isMeetingId, meetingAudioKey } from '@/lib/meetings/audio-keys';
import { requireMeetingStorageConfig } from '@/lib/meetings/config';
import { MeetingRequestError, meetingErrorResponse, meetingOk, parseMeetingBody } from '@/lib/meetings/errors';
import { createMeetingAudioUploadUrl, MEETING_AUDIO_CONTENT_TYPE, UPLOAD_URL_TTL_SECONDS } from '@/lib/meetings/r2';
import { MAX_CHUNK_WAV_BYTES, WAV_HEADER_BYTES } from '@/lib/meetings/wav';

const bodySchema = z.object({
  meetingId: z.string().refine(isMeetingId).optional(),
  index: z.number().int().min(0).max(MAX_CHUNK_COUNT - 1),
  byteLength: z.number().int(),
});

export async function POST(request: Request) {
  try {
    const body = await parseMeetingBody(request, bodySchema);
    if (body.byteLength <= WAV_HEADER_BYTES || body.byteLength > MAX_CHUNK_WAV_BYTES) {
      throw new MeetingRequestError('조각 크기가 허용 범위를 벗어났어요. 다시 시도해 주세요.');
    }

    const storage = requireMeetingStorageConfig();
    const meetingId = body.meetingId ?? createMeetingId();
    const key = meetingAudioKey(meetingId, body.index);
    const uploadUrl = await createMeetingAudioUploadUrl(storage, key, body.byteLength);

    return meetingOk({
      meetingId,
      key,
      uploadUrl,
      contentType: MEETING_AUDIO_CONTENT_TYPE,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    });
  } catch (error) {
    return meetingErrorResponse(error, '업로드 주소를 만들지 못했어요.');
  }
}
