import { expect, test } from 'vitest';
import { createMeetingId, meetingChunkKey } from './chunks';

test('chunk keys live under meeting-audio/<meetingId>/', () => {
  const meetingId = createMeetingId();

  expect(meetingId).toMatch(/^[A-Za-z0-9_-]{12}$/);
  expect(meetingChunkKey(meetingId, 3)).toBe(`meeting-audio/${meetingId}/3.flac`);
});
