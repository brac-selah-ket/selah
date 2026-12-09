import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const nextAfter = vi.hoisted(() => vi.fn());
const runJob = vi.hoisted(() => vi.fn<(job: unknown) => Promise<void>>(async () => {}));
const editReply = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<typeof import('next/server')>()), after: nextAfter }));
vi.mock('@/lib/meetings/summary-job', () => ({ runMeetingSummaryJob: runJob }));
vi.mock('@/lib/discord-sync/discord-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/discord-sync/discord-client')>()),
  editInteractionResponse: editReply,
}));
vi.mock('@/lib/discord-sync/interaction-verify', () => ({ verifyDiscordInteraction: vi.fn(async () => true) }));
vi.mock('@/lib/discord-sync/google-sheets', () => ({ updateRoleSelectionInSheet: vi.fn() }));
vi.mock('@/lib/cache/invalidation', () => ({ expireWorshipPrepSundayDate: vi.fn() }));
vi.mock('@/lib/discord-sync/worship-prep-notifications', () => ({ checkAndSendWorshipPrepReadyNotification: vi.fn() }));

const { POST } = await import('@/app/api/discord/interactions/route');
const { verifyDiscordInteraction } = await import('@/lib/discord-sync/interaction-verify');
const { COMMANDS } = await import('@/scripts/register-discord-commands.mjs');
const { MEETING_NOTICE_MESSAGE, MEETING_NOTICE_COMMAND, MEETING_SUMMARY_COMMAND, LINK_OPTION, TITLE_OPTION } = await import(
  '@/lib/meetings/commands'
);

const { ANNUAL_PLAN_COMMAND } = await import('@/lib/annual-plan/command');

const CRAIG_LINK = 'https://craig.horse/rec/AbCdEf1234?key=k3y';

function interaction(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/discord/interactions', {
    method: 'POST',
    headers: { 'x-signature-ed25519': 'aa', 'x-signature-timestamp': '1' },
    body: JSON.stringify({ id: '1', application_id: 'app', token: 'tok', channel_id: 'invoking', ...body }),
  });
}

function summaryCommand(options: Array<{ name: string; value: string }>) {
  return interaction({ type: 2, data: { name: '회의요약', options } });
}

beforeEach(() => {
  vi.mocked(verifyDiscordInteraction).mockResolvedValue(true);
  vi.stubEnv('DISCORD_BOT_TOKEN', 'token');
  vi.stubEnv('DISCORD_MEETING_CHANNEL_ID', '');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'account');
  vi.stubEnv('R2_ACCESS_KEY_ID', 'access');
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('R2_BUCKET_NAME', 'bucket');
  vi.stubEnv('R2_PUBLIC_BASE_URL', 'https://assets.example.com');
  vi.stubEnv('R2_MEETING_BUCKET_NAME', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('/회의요약 defers privately and starts the job in after()', async () => {
  const response = await POST(summaryCommand([{ name: '링크', value: CRAIG_LINK }, { name: '제목', value: ' 주일 준비 ' }]));

  expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } });
  expect(nextAfter).toHaveBeenCalledTimes(1);
  expect(runJob).not.toHaveBeenCalled();

  await nextAfter.mock.calls[0][0]();
  expect(runJob).toHaveBeenCalledWith(
    expect.objectContaining({
      link: { recordingId: 'AbCdEf1234', key: 'k3y' },
      title: '주일 준비',
      channelId: 'invoking',
      storage: expect.objectContaining({ bucketName: 'bucket' }),
    }),
  );
});

test('/회의요약 posts to DISCORD_MEETING_CHANNEL_ID when it is set and defaults the title', async () => {
  vi.stubEnv('DISCORD_MEETING_CHANNEL_ID', 'meeting-channel');

  await POST(summaryCommand([{ name: '링크', value: CRAIG_LINK }]));
  await nextAfter.mock.calls[0][0]();

  const [job] = runJob.mock.calls[0] as unknown as [{ channelId: string; title: string }];
  expect(job.channelId).toBe('meeting-channel');
  expect(job.title).toMatch(/^\d{4}-\d{2}-\d{2} 회의$/);
});

test('any failure inside after() still reaches the person who ran the command', async () => {
  runJob.mockRejectedValueOnce(new Error('module failed to load'));

  await POST(summaryCommand([{ name: '링크', value: CRAIG_LINK }]));
  await nextAfter.mock.calls[0][0]();

  expect(editReply).toHaveBeenCalledWith('app', 'tok', expect.stringMatching(/^요약을 만들지 못했어요\./));
});

test('the interactions route loads the meeting job only inside after()', async () => {
  const { readFile } = await import('node:fs/promises');
  const commands = await readFile(new URL('../lib/meetings/commands.ts', import.meta.url), 'utf8');
  const route = await readFile(new URL('../app/api/discord/interactions/route.ts', import.meta.url), 'utf8');
  const staticImports = (source: string) => source.match(/^import .*$/gm)?.join('\n') ?? '';

  for (const heavy of ['summary-job', 'audio-mix', 'zip-tracks', 'transcription', 'ffmpeg-static', "'ai'", '@ai-sdk/gateway']) {
    expect(staticImports(commands)).not.toContain(heavy);
    expect(staticImports(route)).not.toContain(heavy);
  }
  expect(commands).toContain("await import('./summary-job')");
});

test('/회의요약 rejects a link that is not Craig without starting anything', async () => {
  const response = await POST(summaryCommand([{ name: '링크', value: 'https://evil.example/rec/AbCdEf1234?key=k3y' }]));

  const body = await response.json();
  expect(body.type).toBe(4);
  expect(body.data.flags).toBe(64);
  expect(body.data.content).toMatch(/Craig 링크가 아니에요/);
  expect(nextAfter).not.toHaveBeenCalled();
});

test('/회의요약 names missing settings instead of deferring', async () => {
  vi.stubEnv('R2_ACCESS_KEY_ID', '');
  vi.stubEnv('DISCORD_BOT_TOKEN', '');

  const response = await POST(summaryCommand([{ name: '링크', value: CRAIG_LINK }]));

  const body = await response.json();
  expect(body.data.flags).toBe(64);
  expect(body.data.content).toContain('DISCORD_BOT_TOKEN, R2_ACCESS_KEY_ID');
  expect(nextAfter).not.toHaveBeenCalled();
});

test('/회의안내 answers in the channel with the recording notice and no mentions', async () => {
  const response = await POST(interaction({ type: 2, data: { name: '회의안내' } }));

  expect(await response.json()).toEqual({
    type: 4,
    data: { content: MEETING_NOTICE_MESSAGE, allowed_mentions: { parse: [] } },
  });
  expect(MEETING_NOTICE_MESSAGE).toContain('요약만 회의 채널에 올라가요');
  expect(MEETING_NOTICE_MESSAGE).toContain('selah가 요약하려고 받아 처리한 임시 사본');
  expect(MEETING_NOTICE_MESSAGE).toContain('Craig 보관 정책(7일)');
});

test('unknown commands, signatures, and the component flow behave as before', async () => {
  expect(await (await POST(interaction({ type: 2, data: { name: '다른명령' } }))).json()).toEqual({
    type: 4,
    data: { content: '지원하지 않는 요청입니다.', flags: 64 },
  });
  expect(await (await POST(interaction({ type: 1 }))).json()).toEqual({ type: 1 });

  const component = await POST(interaction({ type: 3, data: { custom_id: 'unknown', values: [] } }));
  expect((await component.json()).data.content).toBe('처리할 수 없는 요청입니다.');

  vi.mocked(verifyDiscordInteraction).mockResolvedValue(false);
  expect((await POST(summaryCommand([{ name: '링크', value: CRAIG_LINK }]))).status).toBe(401);
  expect(nextAfter).not.toHaveBeenCalled();
});

test('the registration script registers exactly the commands and options the route reads', () => {
  const byName = Object.fromEntries(COMMANDS.map((command: { name: string }) => [command.name, command]));

  expect(Object.keys(byName).sort()).toEqual([MEETING_NOTICE_COMMAND, MEETING_SUMMARY_COMMAND, ANNUAL_PLAN_COMMAND].sort());
  const options = (byName[MEETING_SUMMARY_COMMAND] as unknown as { options: Array<{ name: string; required: boolean }> }).options;
  expect(options.map((option) => [option.name, option.required])).toEqual([
    [LINK_OPTION, true],
    [TITLE_OPTION, false],
  ]);
});
