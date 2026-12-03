import { generateId } from '@/lib/id';

export const MEETING_AUDIO_PREFIX = 'meeting-audio/';

const MEETING_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MEETING_AUDIO_KEY_PATTERN = /^meeting-audio\/[A-Za-z0-9_-]{8,64}\/\d{1,2}\.wav$/;

export function createMeetingId(): string {
  return generateId();
}

export function isMeetingId(value: string): boolean {
  return MEETING_ID_PATTERN.test(value);
}

export function meetingAudioKey(meetingId: string, index: number): string {
  return `${MEETING_AUDIO_PREFIX}${meetingId}/${index}.wav`;
}

/** Only keys this feature issued may be read or deleted through the meeting routes. */
export function isMeetingAudioKey(value: string): boolean {
  return MEETING_AUDIO_KEY_PATTERN.test(value);
}
