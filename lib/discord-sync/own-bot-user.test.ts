import { beforeEach, expect, test, vi } from 'vitest';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function freshClient() {
  vi.resetModules();
  return import('@/lib/discord-sync/discord-client');
}

beforeEach(() => {
  fetchWithTimeout.mockReset();
  vi.stubEnv('DISCORD_BOT_TOKEN', 'test-token');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

test('reads the bot user id once and reuses it', async () => {
  fetchWithTimeout.mockResolvedValue(json(200, { id: 'self-1', bot: true }));
  const { getOwnBotUserId } = await freshClient();

  expect(await getOwnBotUserId()).toBe('self-1');
  expect(await getOwnBotUserId()).toBe('self-1');
  expect(fetchWithTimeout).toHaveBeenCalledOnce();
  expect(fetchWithTimeout.mock.calls[0][0]).toBe('https://discord.com/api/v10/users/@me');
});

test('a failed lookup returns null and is tried again next time', async () => {
  fetchWithTimeout.mockResolvedValueOnce(json(503, { message: 'unavailable' }));
  fetchWithTimeout.mockResolvedValueOnce(json(200, { id: 'self-1' }));
  const { getOwnBotUserId } = await freshClient();

  expect(await getOwnBotUserId()).toBeNull();
  expect(await getOwnBotUserId()).toBe('self-1');
  expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
});

test('no bot token means no lookup and the old any-bot behavior', async () => {
  vi.stubEnv('DISCORD_BOT_TOKEN', '');
  const { getOwnBotUserId } = await freshClient();

  expect(await getOwnBotUserId()).toBeNull();
  expect(fetchWithTimeout).not.toHaveBeenCalled();
});
