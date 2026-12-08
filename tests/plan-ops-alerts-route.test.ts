import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  authorized: true,
  readSpreadsheetValues: vi.fn(),
  sendChannelMessage: vi.fn(),
  store: {
    listUndelivered: vi.fn(),
    get: vi.fn(),
    insertPending: vi.fn(),
    claimExisting: vi.fn(),
    markSent: vi.fn(),
    markFailed: vi.fn(),
  },
}));

vi.mock('@/lib/cron-auth', () => ({ isCronAuthorized: () => state.authorized }));
vi.mock('@/lib/discord-sync/google-sheets', () => ({ readSpreadsheetValues: state.readSpreadsheetValues }));
vi.mock('@/lib/discord-sync/discord-client', () => ({ sendChannelMessage: state.sendChannelMessage }));
vi.mock('@/lib/discord-sync/worship-prep-notification-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/discord-sync/worship-prep-notification-state')>()),
  tursoNotificationStore: state.store,
}));

const { GET } = await import('@/app/api/cron/discord/send-plan-ops-alerts/route');

const VALUES = [
  ['id', '월', '주차', '구분', '제목', '시작일', '비고'],
  ['a1', '1월', '1주', '활동', '신입생환영회', '2027-01-03', '확인 필요(장소)'],
];

function cron(query: string) {
  return new NextRequest(`http://localhost/api/cron/discord/send-plan-ops-alerts${query}`);
}

beforeEach(() => {
  state.authorized = true;
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', 'plan-sheet');
  vi.stubEnv('DISCORD_STAFF_CHANNEL_ID', 'staff');
  state.readSpreadsheetValues.mockReset().mockResolvedValue(structuredClone(VALUES));
  state.sendChannelMessage.mockReset().mockResolvedValue({ id: 'm1' });
  Object.values(state.store).forEach((fn) => fn.mockReset());
  state.store.listUndelivered.mockResolvedValue([]);
  state.store.get.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('unauthorized calls get 401 and do nothing', async () => {
  state.authorized = false;
  const response = await GET(cron('?dryRun=true'));
  expect(response.status).toBe(401);
  expect(state.readSpreadsheetValues).not.toHaveBeenCalled();
  expect(state.store.listUndelivered).not.toHaveBeenCalled();
});

test('dryRun with ?now renders the message, reads only, and neither sends nor writes', async () => {
  const response = await GET(cron('?dryRun=true&now=2027-01-10T00:00:00Z'));
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data).toMatchObject({
    dryRun: true,
    now: '2027-01-10 09:00',
    outcome: 'would-send',
    counts: { new: 1 },
    text: '🛠️ 연간계획 운영 알림 1/10(일)\n· 비고 확인 필요: 「신입생환영회」 — 확인 필요(장소)',
  });
  expect(body.data.types).toEqual([expect.stringMatching(/^plan_ops:[0-9a-f]{16}$/)]);
  expect(state.store.listUndelivered).toHaveBeenCalledWith(expect.objectContaining({ staleBefore: new Date('2027-01-09T23:00:00Z') }));
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
  for (const write of ['insertPending', 'claimExisting', 'markSent', 'markFailed'] as const) {
    expect(state.store[write]).not.toHaveBeenCalled();
  }
});

test('?now is ignored outside a dry run', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
  state.store.insertPending.mockImplementation(async (record) => record);
  const body = await (await GET(cron('?now=2027-01-10T00:00:00Z'))).json();

  expect(body.data).toMatchObject({ dryRun: false, now: '2027-02-01 09:00', outcome: 'sent' });
  expect(state.store.listUndelivered).toHaveBeenCalledWith(expect.objectContaining({ staleBefore: new Date('2027-01-31T23:00:00Z') }));
  expect(state.sendChannelMessage).toHaveBeenCalledWith('staff', expect.stringMatching(/^🛠️ 연간계획 운영 알림 2\/1\(월\)/));
});

test('an invalid ?now in a dry run is a 400', async () => {
  const response = await GET(cron('?dryRun=true&now=not-a-date'));
  expect(response.status).toBe(400);
  expect(state.readSpreadsheetValues).not.toHaveBeenCalled();
});

test('a failed run answers 500', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.store.listUndelivered.mockRejectedValue(new Error('turso down'));
  const response = await GET(cron('?dryRun=true&now=2027-01-10T00:00:00Z'));
  const body = await response.json();

  expect(response.status).toBe(500);
  expect(body).toMatchObject({ success: false, data: { error: 'turso down' } });
});

test('off without the staff channel: 200 with skipReason and nothing read', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('DISCORD_STAFF_CHANNEL_ID', '');
  const response = await GET(cron(''));
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data).toMatchObject({ skipReason: 'missing-config' });
  expect(state.readSpreadsheetValues).not.toHaveBeenCalled();
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
});
