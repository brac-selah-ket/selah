import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  authorized: true,
  readSpreadsheetValues: vi.fn(),
  sendChannelMessage: vi.fn(),
  store: {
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

const { GET } = await import('@/app/api/cron/discord/send-plan-weekly-brief/route');

const VALUES = [
  ['id', '월', '주차', '구분', '제목', '시작일'],
  ['a1', '1월', '1주', '활동', '신입생환영회', '2027-01-03'],
];

function cron(query: string) {
  return new NextRequest(`http://localhost/api/cron/discord/send-plan-weekly-brief${query}`);
}

beforeEach(() => {
  state.authorized = true;
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', 'plan-sheet');
  vi.stubEnv('DISCORD_COMMUNITY_CHANNEL_ID', 'community');
  state.readSpreadsheetValues.mockReset().mockResolvedValue(structuredClone(VALUES));
  state.sendChannelMessage.mockReset().mockResolvedValue({ id: 'm1' });
  Object.values(state.store).forEach((fn) => fn.mockReset());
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
});

test('dryRun with ?now renders the brief and touches neither Discord nor the DB', async () => {
  const response = await GET(cron('?dryRun=true&now=2026-12-26T11:00:00Z'));
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data).toMatchObject({
    dryRun: true,
    now: '2026-12-26 20:00',
    week: { monday: '2026-12-28', sunday: '2027-01-03' },
    type: 'plan_weekly_brief',
    itemCount: 1,
    text: '📅 다음 주 일정 (12/28 ~ 1/3)\n· 1/3(일) 신입생환영회',
  });
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
  Object.values(state.store).forEach((fn) => expect(fn).not.toHaveBeenCalled());
});

test('?now is ignored outside a dry run', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-02T11:00:00Z'));
  state.store.get.mockResolvedValue(null);
  const body = await (await GET(cron('?now=2026-12-26T11:00:00Z'))).json();

  expect(body.data).toMatchObject({ dryRun: false, now: '2027-01-02 20:00', week: { monday: '2027-01-04', sunday: '2027-01-10' } });
  expect(body.data.skipReason).toBe('no-items');
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
});

test('an invalid ?now in a dry run is a 400', async () => {
  const response = await GET(cron('?dryRun=true&now=not-a-date'));
  expect(response.status).toBe(400);
  expect(state.readSpreadsheetValues).not.toHaveBeenCalled();
});

test('a failed run answers 500', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  state.readSpreadsheetValues.mockRejectedValue(new Error('403'));
  const response = await GET(cron('?dryRun=true&now=2026-12-26T11:00:00Z'));
  const body = await response.json();

  expect(response.status).toBe(500);
  expect(body).toMatchObject({ success: false, data: { planError: 'read-failed' } });
});
