import { expect, test } from 'vitest';
import { createMeetingId, isMeetingAudioKey, isMeetingId, meetingAudioKey } from './audio-keys';

test('issued keys live under meeting-audio/ and pass validation', () => {
  const meetingId = createMeetingId();
  const key = meetingAudioKey(meetingId, 3);

  expect(isMeetingId(meetingId)).toBe(true);
  expect(key).toBe(`meeting-audio/${meetingId}/3.wav`);
  expect(isMeetingAudioKey(key)).toBe(true);
});

test.each([
  'sheet-music/abc/0.wav',
  'meeting-audio/../sheet-music/x.pdf',
  'meeting-audio/abcdefgh/0.mp3',
  'meeting-audio/abcdefgh/../../x.wav',
  '/meeting-audio/abcdefgh/0.wav',
  'meeting-audio/short/0.wav',
  'meeting-audio/abcdefgh/123.wav',
  'meeting-audio/abcdefgh/0.wav\n',
  '',
])('rejects %j', (key) => {
  expect(isMeetingAudioKey(key)).toBe(false);
});
