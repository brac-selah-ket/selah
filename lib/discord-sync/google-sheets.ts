import { fetchWithTimeout } from '@/lib/http/fetch-with-timeout';

// Google occasionally accepts a connection and then never answers. Without a
// deadline that stalls until the serverless function's own maxDuration kills the
// whole invocation, so every later step (thread creation included) never runs.
const SHEETS_READ_TIMEOUT_MS = 8000;
const SHEETS_WRITE_TIMEOUT_MS = 10000;
const TOKEN_TIMEOUT_MS = 8000;
const ACCESS_TOKEN_TTL_MS = 55 * 60 * 1000;

interface CachedAccessToken {
  token: string;
  expiresAt: number;
}

let cachedAccessToken: CachedAccessToken | null = null;

function getServiceAccountCredentials(): { clientEmail: string; privateKey: string } {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as { client_email?: string; private_key?: string };
      if (parsed.client_email && parsed.private_key) {
        return {
          clientEmail: parsed.client_email,
          privateKey: parsed.private_key,
        };
      }
    } catch {}
  }

  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_PRIVATE_KEY;
  if (clientEmail && privateKey) {
    return {
      clientEmail,
      privateKey,
    };
  }

  throw new Error('Google service account credentials are not configured');
}

function getGoogleSheetId(): string {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  if (!sheetId) {
    throw new Error('GOOGLE_SHEET_ID is not set');
  }
  return sheetId;
}

function normalizePrivateKey(value: string): string {
  let normalized = value.trim();
  while (normalized.startsWith('"') && normalized.endsWith('"') && normalized.length >= 2) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized.replace(/\\n/g, '\n').trim();
}

function toBase64Url(obj: unknown): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const stripped = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const bytes = Uint8Array.from(atob(stripped), (char) => char.charCodeAt(0));
  const buffer = new ArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function getGoogleAccessToken(): Promise<string> {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now()) {
    return cachedAccessToken.token;
  }

  const { clientEmail, privateKey } = getServiceAccountCredentials();
  const now = Math.floor(Date.now() / 1000);

  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const unsignedToken = `${toBase64Url(header)}.${toBase64Url(payload)}`;

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(normalizePrivateKey(privateKey)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsignedToken));
  const sigBytes = new Uint8Array(signature);
  const sig = btoa(String.fromCharCode(...sigBytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jwt = `${unsignedToken}.${sig}`;

  const tokenResponse = await fetchWithTimeout(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
    },
    { timeoutMs: TOKEN_TIMEOUT_MS, retries: 1, label: 'Google token exchange' },
  );

  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error(`Google token exchange failed: ${JSON.stringify(tokenData)}`);
  }

  const accessToken = tokenData.access_token as string;
  cachedAccessToken = { token: accessToken, expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS };
  return accessToken;
}

export async function readRoleOptionsFromSheet(sheetName = 'DB_Options'): Promise<string[]> {
  const sheetId = getGoogleSheetId();
  const accessToken = await getGoogleAccessToken();
  const range = encodeURIComponent(`${sheetName}!A:A`);

  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    { timeoutMs: SHEETS_READ_TIMEOUT_MS, retries: 1, label: `Sheet options read (${sheetName})` },
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Failed to read sheet options: ${JSON.stringify(data)}`);
  }

  const values = (data.values ?? []) as string[][];
  return values
    .map((row) => row[0]?.trim() ?? '')
    .filter(Boolean);
}

export interface SheetWorshipData {
  preacher?: string;
  leader?: string;
  worshipLeader?: string;
  title?: string;
  scripture?: string;
  songs?: string[];
}

export interface SheetWorshipRow {
  date: string;
  preacher: string | null;
  leader: string | null;
  worshipLeader: string | null;
  title: string | null;
  scripture: string | null;
  songs: string[];
}

function normalizeCell(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function toIsoDateFromSheetDate(value: string): string | null {
  if (!/^\d{4}\.\d{2}\.\d{2}$/.test(value)) {
    return null;
  }

  return value.replace(/\./g, '-');
}

function toSheetDateFromIsoDate(value: string): string {
  const [year, month, day] = value.split('-');
  return `${year}.${month}.${day}`;
}

function mapSheetRowToWorshipRow(values: string[]): SheetWorshipRow | null {
  const date = normalizeCell(values[0]);
  if (!date) {
    return null;
  }

  const isoDate = toIsoDateFromSheetDate(date);
  if (!isoDate) {
    return null;
  }

  const songs = [values[10], values[11], values[12], values[13]].map((song) => normalizeCell(song)).filter(Boolean) as string[];

  return {
    date: isoDate,
    preacher: normalizeCell(values[1]),
    leader: normalizeCell(values[2]),
    worshipLeader: normalizeCell(values[3]),
    title: normalizeCell(values[8]),
    scripture: normalizeCell(values[9]),
    songs,
  };
}

async function readValues(range: string, sheetId = getGoogleSheetId()): Promise<string[][]> {
  const accessToken = await getGoogleAccessToken();

  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    { timeoutMs: SHEETS_READ_TIMEOUT_MS, retries: 1, label: `Sheet values read (${range})` },
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Failed to read sheet values: ${JSON.stringify(data)}`);
  }

  return (data.values ?? []) as string[][];
}

/**
 * Reads a range from a spreadsheet other than the DB one, with the same service
 * account. The account only needs view access for this.
 */
export async function readSpreadsheetValues(spreadsheetId: string, range: string): Promise<string[][]> {
  return readValues(range, spreadsheetId);
}

export async function readWorshipDataByDate(isoDate: string, sheetName = 'DB'): Promise<SheetWorshipRow | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return null;
  }

  const formattedDate = toSheetDateFromIsoDate(isoDate);
  const row = await findRowByDate(sheetName, formattedDate);
  if (!row) {
    return null;
  }

  const values = await readValues(`${sheetName}!B${row}:O${row}`);
  const rowValues = values[0] ?? [];
  return mapSheetRowToWorshipRow(rowValues);
}

export async function readRecentWorshipData(weeks = 8, sheetName = 'DB'): Promise<SheetWorshipRow[]> {
  const values = await readValues(`${sheetName}!B:O`);

  const rows = values
    .map((row) => mapSheetRowToWorshipRow(row))
    .filter((row): row is SheetWorshipRow => row !== null)
    .sort((a, b) => b.date.localeCompare(a.date));

  return rows.slice(0, Math.max(0, weeks));
}

export async function readRoleOptionsWithFallback(sheetName = 'DB_Options'): Promise<string[]> {
  try {
    const fromSheet = await readRoleOptionsFromSheet(sheetName);
    if (fromSheet.length > 0) {
      return fromSheet;
    }
  } catch {}

  const raw = process.env.DISCORD_ROLE_OPTIONS || '';
  const fromEnv = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (fromEnv.length === 0) {
    throw new Error('Role options are empty. Configure DB_Options sheet or DISCORD_ROLE_OPTIONS env.');
  }

  return fromEnv;
}

function formatYYMMDDToSheetDate(sundayDate: string): string {
  const yy = sundayDate.slice(0, 2);
  const mm = sundayDate.slice(2, 4);
  const dd = sundayDate.slice(4, 6);
  return `20${yy}.${mm}.${dd}`;
}

export async function findRowByDate(sheetName: string, formattedDate: string): Promise<number | null> {
  const sheetId = getGoogleSheetId();
  const accessToken = await getGoogleAccessToken();
  const range = encodeURIComponent(`${sheetName}!B:B`);

  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    { timeoutMs: SHEETS_READ_TIMEOUT_MS, retries: 1, label: `Sheet date column read (${sheetName})` },
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Failed to read date column: ${JSON.stringify(data)}`);
  }

  const values = (data.values ?? []) as string[][];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]?.[0]?.trim();
    if (value === formattedDate) {
      return i + 1;
    }
  }

  return null;
}

function roleColumnByCustomId(customId: string): string {
  if (customId === 'preacher-select') return 'C';
  if (customId === 'leader-select') return 'D';
  if (customId === 'worship-leader-select') return 'E';
  throw new Error(`Unsupported customId: ${customId}`);
}

export async function updateRoleSelectionInSheet(customId: string, selectedValue: string, sundayDate: string): Promise<void> {
  const sheetName = 'DB';
  const formattedDate = formatYYMMDDToSheetDate(sundayDate);
  const row = await findRowByDate(sheetName, formattedDate);

  if (!row) {
    throw new Error(`No matching date row for ${formattedDate}`);
  }

  const sheetId = getGoogleSheetId();
  const accessToken = await getGoogleAccessToken();
  const column = roleColumnByCustomId(customId);
  const range = encodeURIComponent(`${sheetName}!${column}${row}`);

  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        range: `${sheetName}!${column}${row}`,
        majorDimension: 'ROWS',
        values: [[selectedValue]],
      }),
    },
    { timeoutMs: SHEETS_WRITE_TIMEOUT_MS, label: 'Sheet role selection update' },
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Failed to update role selection: ${JSON.stringify(data)}`);
  }
}

async function batchUpdateValues(updates: Array<{ range: string; values: string[][] }>, label: string): Promise<void> {
  if (updates.length === 0) {
    return;
  }

  const sheetId = getGoogleSheetId();
  const accessToken = await getGoogleAccessToken();
  const response = await fetchWithTimeout(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: updates,
      }),
    },
    { timeoutMs: SHEETS_WRITE_TIMEOUT_MS, label },
  );

  const result = await response.json();
  if (!response.ok) {
    throw new Error(`Failed to update ${label}: ${JSON.stringify(result)}`);
  }
}

export async function updateWorshipData(sheetName: string, row: number, data: SheetWorshipData): Promise<void> {
  const updates: Array<{ range: string; values: string[][] }> = [];

  if (data.preacher) {
    updates.push({ range: `${sheetName}!C${row}`, values: [[data.preacher]] });
  }
  if (data.leader) {
    updates.push({ range: `${sheetName}!D${row}`, values: [[data.leader]] });
  }
  if (data.worshipLeader) {
    updates.push({ range: `${sheetName}!E${row}`, values: [[data.worshipLeader]] });
  }
  if (data.title) {
    updates.push({ range: `${sheetName}!J${row}`, values: [[data.title]] });
  }
  if (data.scripture) {
    updates.push({ range: `${sheetName}!K${row}`, values: [[data.scripture]] });
  }
  if (data.songs && data.songs.length > 0) {
    const songColumns = ['L', 'M', 'N', 'O'];
    data.songs.slice(0, songColumns.length).forEach((song, index) => {
      updates.push({ range: `${sheetName}!${songColumns[index]}${row}`, values: [[song]] });
    });
  }

  await batchUpdateValues(updates, 'worship data update');
}

const CONTI_SONG_COLUMNS = ['L', 'M', 'N', 'O'];

// Unlike updateWorshipData's partial song update, this always rewrites every
// song column — a conti with fewer than 4 songs must blank the leftover
// cells instead of leaving a previous week's song sitting there.
export async function updateContiSongsInSheet(sheetName: string, row: number, songTitles: readonly string[]): Promise<void> {
  const updates = CONTI_SONG_COLUMNS.map((column, index) => ({
    range: `${sheetName}!${column}${row}`,
    values: [[songTitles[index]?.trim() ?? '']],
  }));

  await batchUpdateValues(updates, 'conti songs update');
}
