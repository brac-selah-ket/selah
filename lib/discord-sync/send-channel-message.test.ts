import { afterEach, expect, test, vi } from 'vitest';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));

const { sendChannelMessage } = await import('@/lib/discord-sync/discord-client');
const { DiscordConfigError, DiscordHttpError, isDiscordRefusal } = await import('@/lib/discord-sync/discord-errors');
const { FetchTimeoutError } = await vi.importActual<typeof import('@/lib/http/fetch-with-timeout')>('@/lib/http/fetch-with-timeout');

function sentBody() {
  return JSON.parse(fetchWithTimeout.mock.calls.at(-1)![1].body);
}

afterEach(() => {
  vi.unstubAllEnvs();
  fetchWithTimeout.mockReset();
});

test('mentions stay off unless @everyone is asked for, and then only everyone may ping', async () => {
  vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
  fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({ id: 'm' }), { status: 200 }));

  await sendChannelMessage('c', 'hi');
  expect(sentBody().allowed_mentions).toEqual({ parse: [] });

  await sendChannelMessage('c', '@everyone hi', { mentionEveryone: true });
  expect(sentBody()).toEqual({ content: '@everyone hi', allowed_mentions: { parse: ['everyone'] } });

  await sendChannelMessage('c', 'hi', { mentionEveryone: false });
  expect(sentBody().allowed_mentions).toEqual({ parse: [] });
});

test('only a 4xx/5xx answer or a missing token counts as certainly not sent', async () => {
  vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
  for (const status of [400, 403, 429, 500, 503]) {
    fetchWithTimeout.mockResolvedValueOnce(new Response('nope', { status }));
    const error = await sendChannelMessage('c', 'hi').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DiscordHttpError);
    expect(error).toMatchObject({ status });
    expect(isDiscordRefusal(error)).toBe(true);
  }

  vi.stubEnv('DISCORD_BOT_TOKEN', '');
  const noToken = await sendChannelMessage('c', 'hi').catch((caught: unknown) => caught);
  expect(noToken).toBeInstanceOf(DiscordConfigError);
  expect(isDiscordRefusal(noToken)).toBe(true);

  expect(isDiscordRefusal(new FetchTimeoutError('Send channel message', 10000, 1))).toBe(false);
  expect(isDiscordRefusal(new Error('Send channel message failed: fetch failed', { cause: new TypeError('fetch failed') }))).toBe(false);
  expect(isDiscordRefusal(new SyntaxError('Unexpected end of JSON input'))).toBe(false);
});
