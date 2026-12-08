import { afterEach, expect, test, vi } from 'vitest';

const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/http/fetch-with-timeout', () => ({ fetchWithTimeout }));

const { sendChannelMessage } = await import('@/lib/discord-sync/discord-client');

function sentBody() {
  return JSON.parse(fetchWithTimeout.mock.calls.at(-1)![1].body);
}

afterEach(() => {
  vi.unstubAllEnvs();
  fetchWithTimeout.mockReset();
});

test('mentions stay off unless a role is named, and then only that role may ping', async () => {
  vi.stubEnv('DISCORD_BOT_TOKEN', 'fake-token-for-test');
  fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({ id: 'm' }), { status: 200 }));

  await sendChannelMessage('c', 'hi');
  expect(sentBody().allowed_mentions).toEqual({ parse: [] });

  await sendChannelMessage('c', '<@&r1> hi', { roleIds: ['r1'] });
  expect(sentBody().allowed_mentions).toEqual({ parse: [], roles: ['r1'] });

  await sendChannelMessage('c', 'hi', { roleIds: [] });
  expect(sentBody().allowed_mentions).toEqual({ parse: [] });
});
