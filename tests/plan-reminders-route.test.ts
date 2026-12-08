import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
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

vi.mock('@/lib/cron-auth', () => ({ isCronAuthorized: () => true }));
vi.mock('@/lib/discord-sync/google-sheets', () => ({ readSpreadsheetValues: state.readSpreadsheetValues }));
vi.mock('@/lib/discord-sync/discord-client', () => ({ sendChannelMessage: state.sendChannelMessage }));
vi.mock('@/lib/discord-sync/worship-prep-notification-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/discord-sync/worship-prep-notification-state')>()),
  tursoNotificationStore: state.store,
}));

const { GET } = await import('@/app/api/cron/discord/send-plan-reminders/route');

const VALUES = [
  ['id', '월', '주차', '구분', '제목', '시작일', '원본행', '리마인드', '발송시각(KST)'],
  ['a1', '1월', '2주', '활동', '겨울 수련회', '2027-01-08', '7', 'D-7, D-1', '2027-01-01 20:00, 2027-01-07 20:00'],
];

function cron(query: string) {
  return new NextRequest(`http://localhost/api/cron/discord/send-plan-reminders${query}`);
}

beforeEach(() => {
  vi.stubEnv('GOOGLE_PLAN_SHEET_ID', 'plan-sheet');
  vi.stubEnv('DISCORD_COMMUNITY_CHANNEL_ID', 'community');
  vi.stubEnv('DISCORD_PLAN_REMINDER_ROLE_ID', 'role-1');
  state.readSpreadsheetValues.mockReset().mockResolvedValue(structuredClone(VALUES));
  state.sendChannelMessage.mockReset().mockResolvedValue({ id: 'm1' });
  Object.values(state.store).forEach((fn) => fn.mockReset());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('dryRun with ?now lists the due reminder and touches neither Discord nor the DB', async () => {
  const response = await GET(cron('?dryRun=true&now=2027-01-07T11:30:00Z'));
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.data).toMatchObject({ dryRun: true, now: '2027-01-07 20:30', planYear: 2027 });
  expect(body.data.items).toEqual([
    expect.objectContaining({ representativeId: 'a1', sourceRow: '7', sendAt: '2027-01-07 20:00', mention: true, text: '<@&role-1> 📅 내일 1/8(금) 겨울 수련회' }),
  ]);
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
  Object.values(state.store).forEach((fn) => expect(fn).not.toHaveBeenCalled());
});

test('?now is ignored outside a dry run', async () => {
  state.store.get.mockResolvedValue(null);
  const body = await (await GET(cron('?now=2027-01-07T11:30:00Z'))).json();

  expect(body.data.dryRun).toBe(false);
  expect(body.data.now).not.toBe('2027-01-07 20:30');
  expect(state.sendChannelMessage).not.toHaveBeenCalled();
});

test('missing channel env turns the cron off', async () => {
  vi.stubEnv('DISCORD_COMMUNITY_CHANNEL_ID', '');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const body = await (await GET(cron(''))).json();

  expect(body.data.skipReason).toBe('missing-config');
  expect(state.readSpreadsheetValues).not.toHaveBeenCalled();
});
