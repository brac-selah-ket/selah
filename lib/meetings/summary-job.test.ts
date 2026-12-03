import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const craig = vi.hoisted(() => ({
  getCraigDurationSeconds: vi.fn(),
  waitForCraigOutput: vi.fn(),
  downloadCraigFile: vi.fn(),
}));
const mix = vi.hoisted(() => ({ writeTracks: vi.fn(), mixToSegments: vi.fn() }));
const r2 = vi.hoisted(() => ({ putMeetingAudio: vi.fn(), readMeetingAudio: vi.fn(), deleteMeetingAudio: vi.fn() }));
const ai = vi.hoisted(() => ({ transcribe: vi.fn(), generateText: vi.fn() }));
const discord = vi.hoisted(() => ({ sendChannelMessage: vi.fn() }));
const fs = vi.hoisted(() => ({ readFile: vi.fn(), rm: vi.fn(), mkdtemp: vi.fn() }));

vi.mock('./craig', () => craig);
vi.mock('./audio-mix', () => ({ ...mix, SEGMENT_SECONDS: 1500 }));
vi.mock('./r2', () => r2);
vi.mock('ai', () => ({ experimental_transcribe: ai.transcribe, generateText: ai.generateText }));
vi.mock('@ai-sdk/gateway', () => ({ gateway: { transcriptionModel: (id: string) => ({ id }) } }));
vi.mock('@/lib/discord-sync/discord-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/discord-sync/discord-client')>()),
  sendChannelMessage: discord.sendChannelMessage,
}));
vi.mock('node:fs/promises', () => fs);

const { runMeetingSummaryJob, MAX_RECORDING_SECONDS } = await import('./summary-job');

const RAW_TRANSCRIPT = '원문 받아쓰기 문장';
const notify = vi.fn(async () => {});

function job() {
  return {
    link: { recordingId: 'AbCdEf1234', key: 'k3y' },
    title: '주일 준비',
    channelId: 'meeting-channel',
    storage: { bucketName: 'bucket', r2: {} as never },
    notify,
  };
}

function uploadedKeys(): string[] {
  return r2.putMeetingAudio.mock.calls.map((call) => call[1]);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fs.mkdtemp.mockResolvedValue('/tmp/meeting-test');
  fs.readFile.mockImplementation(async (path: string) => new TextEncoder().encode(path));
  fs.rm.mockResolvedValue(undefined);
  craig.getCraigDurationSeconds.mockResolvedValue(3000);
  craig.waitForCraigOutput.mockResolvedValue({ fileName: 'rec.zip', size: 1000 });
  craig.downloadCraigFile.mockResolvedValue(new Uint8Array([1]));
  mix.writeTracks.mockResolvedValue(['/tmp/meeting-test/tracks/track-0.opus', '/tmp/meeting-test/tracks/track-1.opus']);
  mix.mixToSegments.mockResolvedValue(['/tmp/meeting-test/segments/000.flac', '/tmp/meeting-test/segments/001.flac', '/tmp/meeting-test/segments/002.flac']);
  r2.putMeetingAudio.mockResolvedValue(undefined);
  r2.readMeetingAudio.mockImplementation(async (_storage, key: string) => new TextEncoder().encode(key));
  r2.deleteMeetingAudio.mockResolvedValue(undefined);
  ai.transcribe.mockImplementation(async ({ audio }: { audio: Uint8Array }) => ({
    text: `${RAW_TRANSCRIPT} ${new TextDecoder().decode(audio)}`,
  }));
  ai.generateText.mockResolvedValue({ text: '**한 줄 요약**\n찬양 순서를 정했다.' });
  discord.sendChannelMessage.mockResolvedValue({ id: 'message' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test('posts only the summary to the meeting channel and deletes every chunk', async () => {
  await runMeetingSummaryJob(job());

  expect(discord.sendChannelMessage.mock.calls).toEqual([
    ['meeting-channel', '## 📝 주일 준비 회의 요약\n**한 줄 요약**\n찬양 순서를 정했다.'],
  ]);
  expect(discord.sendChannelMessage.mock.calls.flat().join('\n')).not.toContain(RAW_TRANSCRIPT);

  const keys = uploadedKeys();
  expect(keys).toHaveLength(3);
  expect(keys.every((key) => /^meeting-audio\/[A-Za-z0-9_-]{12}\/\d\.flac$/.test(key))).toBe(true);
  expect(r2.deleteMeetingAudio.mock.calls.map((call) => call[1])).toEqual(keys);
  expect(fs.rm).toHaveBeenCalledWith('/tmp/meeting-test', { recursive: true, force: true });
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('<#meeting-channel>에 올렸어요'));
});

test('transcribes chunks with the gateway model and orders them on the recording timeline', async () => {
  await runMeetingSummaryJob(job());

  expect(ai.transcribe.mock.calls[0][0].model).toEqual({ id: 'google/gemini-3.5-transcribe' });
  expect(ai.generateText.mock.calls[0][0].model).toBe('google/gemini-3.8-flash');
  const prompt: string = ai.generateText.mock.calls[0][0].prompt;
  expect(prompt.indexOf('[00:00:00부터]')).toBeLessThan(prompt.indexOf('[00:25:00부터]'));
  expect(prompt.indexOf('[00:25:00부터]')).toBeLessThan(prompt.indexOf('[00:50:00부터]'));
});

test('deletes the uploaded chunks when transcription fails and tells the user', async () => {
  ai.transcribe.mockRejectedValue(new Error('model unavailable'));

  await runMeetingSummaryJob(job());

  expect(discord.sendChannelMessage).not.toHaveBeenCalled();
  expect(r2.deleteMeetingAudio.mock.calls.map((call) => call[1])).toEqual(uploadedKeys());
  expect(r2.deleteMeetingAudio).toHaveBeenCalledTimes(3);
  expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/^요약을 만들지 못했어요/));
});

test('refuses a recording over the length limit before asking Craig to build files', async () => {
  craig.getCraigDurationSeconds.mockResolvedValue(MAX_RECORDING_SECONDS + 60);

  await runMeetingSummaryJob(job());

  expect(craig.waitForCraigOutput).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('최대 120분까지'));
});

test('refuses a Craig output over the size cap before downloading', async () => {
  craig.waitForCraigOutput.mockResolvedValue({ fileName: 'rec.zip', size: 400 * 1024 * 1024 });

  await runMeetingSummaryJob(job());

  expect(craig.downloadCraigFile).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('300MB를 넘어서'));
});

test('a recording with no speech is reported without posting', async () => {
  ai.transcribe.mockResolvedValue({ text: '  ' });

  await runMeetingSummaryJob(job());

  expect(ai.generateText).not.toHaveBeenCalled();
  expect(discord.sendChannelMessage).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('받아쓸 말을 찾지 못했어요'));
});
