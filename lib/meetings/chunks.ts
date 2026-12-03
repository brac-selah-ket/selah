import { generateId } from '@/lib/id';

export const MEETING_AUDIO_PREFIX = 'meeting-audio/';

export function createMeetingId(): string {
  return generateId();
}

export function meetingChunkKey(meetingId: string, index: number): string {
  return `${MEETING_AUDIO_PREFIX}${meetingId}/${index}.flac`;
}
