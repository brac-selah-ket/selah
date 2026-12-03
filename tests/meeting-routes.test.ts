import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const r2 = vi.hoisted(() => ({
  readMeetingAudio: vi.fn(),
  deleteMeetingAudio: vi.fn(),
  createMeetingAudioUploadUrl: vi.fn(),
}));
const ai = vi.hoisted(() => ({ transcribe: vi.fn(), generateText: vi.fn() }));
const discord = vi.hoisted(() => ({ sendChannelMessage: vi.fn() }));

vi.mock('@/lib/meetings/r2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/meetings/r2')>()),
  ...r2,
}));
vi.mock('ai', () => ({ experimental_transcribe: ai.transcribe, generateText: ai.generateText }));
vi.mock('@ai-sdk/gateway', () => ({ gateway: { transcriptionModel: (id: string) => ({ id }) } }));
vi.mock('@/lib/discord-sync/discord-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/discord-sync/discord-client')>()),
  sendChannelMessage: discord.sendChannelMessage,
}));

const { POST: transcribePost } = await import('@/app/api/meetings/transcribe/route');
const { POST: cleanupPost } = await import('@/app/api/meetings/cleanup/route');
const { POST: noticePost } = await import('@/app/api/meetings/notice/route');
const { POST: summarizePost } = await import('@/app/api/meetings/summarize/route');
const { POST: uploadUrlPost } = await import('@/app/api/meetings/upload-url/route');

const KEY = 'meeting-audio/abcdefgh1234/0.wav';

function jsonRequest(body: unknown): Request {
  return new Request('http://localhost/api/meetings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function stubConfiguredEnv() {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'account');
  vi.stubEnv('R2_ACCESS_KEY_ID', 'access');
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('R2_BUCKET_NAME', 'bucket');
  vi.stubEnv('R2_PUBLIC_BASE_URL', 'https://assets.example.com');
  vi.stubEnv('R2_MEETING_BUCKET_NAME', '');
  vi.stubEnv('DISCORD_BOT_TOKEN', 'token');
  vi.stubEnv('DISCORD_MEETING_CHANNEL_ID', 'meeting-channel');
}

beforeEach(() => {
  stubConfiguredEnv();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  r2.readMeetingAudio.mockResolvedValue(new Uint8Array([1, 2, 3]));
  r2.deleteMeetingAudio.mockResolvedValue(undefined);
  r2.createMeetingAudioUploadUrl.mockResolvedValue('https://r2.example/upload');
  discord.sendChannelMessage.mockResolvedValue({ id: 'message' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test('transcribe returns whole-recording segment times and deletes the chunk', async () => {
  ai.transcribe.mockResolvedValue({ text: '안녕하세요', segments: [{ text: '안녕하세요', startSecond: 2, endSecond: 4 }] });

  const response = await transcribePost(jsonRequest({ key: KEY, index: 1, offsetSeconds: 1500 }));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    success: true,
    data: { index: 1, offsetSeconds: 1500, text: '안녕하세요', segments: [{ text: '안녕하세요', startSecond: 1502, endSecond: 1504 }] },
  });
  expect(ai.transcribe.mock.calls[0][0].model).toEqual({ id: 'google/gemini-3.5-transcribe' });
  expect(r2.deleteMeetingAudio).toHaveBeenCalledWith(expect.objectContaining({ bucketName: 'bucket' }), KEY);
});

test('transcribe deletes the chunk even when transcription fails', async () => {
  ai.transcribe.mockRejectedValue(new Error('model unavailable'));

  const response = await transcribePost(jsonRequest({ key: KEY, index: 0, offsetSeconds: 0 }));

  expect(response.status).toBe(500);
  expect((await response.json()).success).toBe(false);
  expect(r2.deleteMeetingAudio).toHaveBeenCalledWith(expect.anything(), KEY);
});

test('transcribe refuses keys outside meeting-audio/ without touching storage', async () => {
  const response = await transcribePost(jsonRequest({ key: 'sheet-music/a.pdf', index: 0, offsetSeconds: 0 }));

  expect(response.status).toBe(400);
  expect(r2.readMeetingAudio).not.toHaveBeenCalled();
  expect(r2.deleteMeetingAudio).not.toHaveBeenCalled();
});

test('cleanup deletes only when every key is a meeting chunk', async () => {
  const rejected = await cleanupPost(jsonRequest({ keys: [KEY, 'sheet-music/a.pdf'] }));
  expect(rejected.status).toBe(400);
  expect(r2.deleteMeetingAudio).not.toHaveBeenCalled();

  const accepted = await cleanupPost(jsonRequest({ keys: [KEY, 'meeting-audio/abcdefgh1234/1.wav'] }));
  expect(await accepted.json()).toEqual({ success: true, data: { deleted: 2, failed: 0 } });
  expect(r2.deleteMeetingAudio).toHaveBeenCalledTimes(2);
});

test('notice answers 503 with the missing variable names only', async () => {
  vi.stubEnv('DISCORD_MEETING_CHANNEL_ID', '');

  const response = await noticePost();

  expect(response.status).toBe(503);
  const body = await response.json();
  expect(body.missing).toEqual(['DISCORD_MEETING_CHANNEL_ID']);
  expect(body.error).not.toContain('token');
  expect(discord.sendChannelMessage).not.toHaveBeenCalled();
});

test('upload-url answers 503 when R2 is not configured', async () => {
  vi.stubEnv('R2_ACCESS_KEY_ID', '');

  const response = await uploadUrlPost(jsonRequest({ index: 0, byteLength: 1000 }));

  expect(response.status).toBe(503);
  expect((await response.json()).missing).toEqual(['R2_ACCESS_KEY_ID']);
});

test('upload-url refuses a chunk over the size cap', async () => {
  const response = await uploadUrlPost(jsonRequest({ index: 0, byteLength: 60_000_000 }));

  expect(response.status).toBe(400);
  expect(r2.createMeetingAudioUploadUrl).not.toHaveBeenCalled();
});

test('upload-url issues a key under a new meeting id', async () => {
  const response = await uploadUrlPost(jsonRequest({ index: 2, byteLength: 1000 }));
  const { data } = await response.json();

  expect(data.key).toBe(`meeting-audio/${data.meetingId}/2.wav`);
  expect(data.uploadUrl).toBe('https://r2.example/upload');
  expect(r2.createMeetingAudioUploadUrl).toHaveBeenCalledWith(expect.anything(), data.key, 1000);
});

test('summarize posts a long summary in parts and attaches the transcript to the last one', async () => {
  const longBody = Array.from({ length: 80 }, (_, i) => `- 논의 ${i} ${'가'.repeat(40)}`).join('\n');
  ai.generateText.mockResolvedValue({ text: `**한 줄 요약**\n찬양 순서를 정했다.\n${longBody}` });

  const response = await summarizePost(
    jsonRequest({ title: '2026-12-03 회의', transcripts: [{ index: 0, offsetSeconds: 0, text: '받아쓴 내용' }] }),
  );

  expect(response.status).toBe(200);
  const calls = discord.sendChannelMessage.mock.calls;
  expect(calls.length).toBeGreaterThan(1);
  expect(calls[0][0]).toBe('meeting-channel');
  expect(calls[0][1]).toMatch(/^## 📝 2026-12-03 회의 회의 요약/);
  expect(calls.slice(0, -1).every((call) => call[2] === undefined)).toBe(true);
  expect(calls.at(-1)?.[2]).toEqual({
    name: expect.stringMatching(/^transcript-\d{4}-\d{2}-\d{2}\.txt$/),
    content: expect.stringContaining('받아쓴 내용'),
  });
  expect(ai.generateText.mock.calls[0][0].model).toBe('google/gemini-3.8-flash');
});

test('summarize returns the summary when Discord posting fails', async () => {
  ai.generateText.mockResolvedValue({ text: '**한 줄 요약**\n내용' });
  discord.sendChannelMessage.mockRejectedValue(new Error('Discord down'));

  const response = await summarizePost(
    jsonRequest({ title: '회의', transcripts: [{ index: 0, offsetSeconds: 0, text: '내용' }] }),
  );

  expect(response.status).toBe(502);
  const body = await response.json();
  expect(body.success).toBe(false);
  expect(body.data.summary).toContain('## 📝 회의 회의 요약');
});

test('summarize checks Discord settings before spending a model call', async () => {
  vi.stubEnv('DISCORD_BOT_TOKEN', '');

  const response = await summarizePost(
    jsonRequest({ title: '회의', transcripts: [{ index: 0, offsetSeconds: 0, text: '내용' }] }),
  );

  expect(response.status).toBe(503);
  expect(ai.generateText).not.toHaveBeenCalled();
});
