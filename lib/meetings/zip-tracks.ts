import { mkdir, open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Inflate } from 'fflate';
import { MeetingUserError } from './errors';

const MiB = 1024 * 1024;
export const MAX_TRACKS = 32;
export const MAX_EXTRACTED_BYTES = 300 * MiB;
const AUDIO_EXTENSIONS = new Set(['.opus', '.ogg', '.oga', '.flac', '.wav', '.aac', '.m4a', '.mp3']);

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
const MAX_ZIP_COMMENT = 0xffff;
const STORED = 0;
const DEFLATE = 8;
// Deflate expands at most ~1032x, so one 16 KiB input piece yields at most ~16.5 MiB before the next size check.
const INFLATE_PIECE = 16 * 1024;

interface ZipEntry {
  name: string;
  method: number;
  localOffset: number;
  dataStart: number;
  dataEnd: number;
}

const badZip = () => new MeetingUserError('Craig 녹음 파일(zip)을 풀지 못했어요.');

/**
 * Writes the speaker tracks of a Craig download to `dir` as track-<n>.<ext>, so a
 * name inside the zip never decides a path on disk. Sizes in the zip headers are
 * not trusted: the bytes actually written are counted against `maxExtractedBytes`.
 */
export async function writeTracks(
  download: { fileName: string; bytes: Uint8Array },
  dir: string,
  { maxExtractedBytes = MAX_EXTRACTED_BYTES }: { maxExtractedBytes?: number } = {},
): Promise<string[]> {
  await mkdir(dir, { recursive: true });

  const extension = extname(download.fileName).toLowerCase();
  if (AUDIO_EXTENSIONS.has(extension)) {
    if (download.bytes.byteLength > maxExtractedBytes) throw tooLarge(maxExtractedBytes);
    const path = join(dir, `track-0${extension}`);
    await writeChunks(path, [download.bytes]);
    return [path];
  }
  if (extension !== '.zip') {
    throw new MeetingUserError('Craig 녹음 파일 형식을 알 수 없어요.');
  }

  const tracks = readZipEntries(download.bytes)
    .filter((entry) => AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (tracks.length === 0) {
    throw new MeetingUserError('녹음 파일에서 오디오 트랙을 찾지 못했어요.');
  }
  if (tracks.length > MAX_TRACKS) {
    throw new MeetingUserError(`트랙이 ${tracks.length}개예요. 트랙 ${MAX_TRACKS}개까지 처리할 수 있어요.`);
  }

  let extracted = 0;
  const paths: string[] = [];
  for (const [index, entry] of tracks.entries()) {
    const path = join(dir, `track-${index}${extname(entry.name).toLowerCase()}`);
    const file = await open(path, 'w');
    try {
      for (const chunks of entryChunks(download.bytes.subarray(entry.dataStart, entry.dataEnd), entry.method)) {
        for (const chunk of chunks) {
          extracted += chunk.byteLength;
          if (extracted > maxExtractedBytes) throw tooLarge(maxExtractedBytes);
          await file.write(chunk);
        }
      }
    } finally {
      await file.close();
    }
    paths.push(path);
  }
  return paths;
}

function* entryChunks(data: Uint8Array, method: number): Generator<Uint8Array[]> {
  if (method === STORED) {
    yield [data];
    return;
  }
  if (method !== DEFLATE) throw badZip();

  const output: Uint8Array[] = [];
  const inflater = new Inflate((chunk) => {
    output.push(chunk);
  });
  for (let offset = 0; offset < data.byteLength || offset === 0; offset += INFLATE_PIECE) {
    const end = Math.min(offset + INFLATE_PIECE, data.byteLength);
    try {
      inflater.push(data.subarray(offset, end), end === data.byteLength);
    } catch {
      throw badZip();
    }
    yield output.splice(0);
    if (end === data.byteLength) break;
  }
}

/** Reads the central directory and rejects entries whose data overlaps, so no byte range is extracted twice. */
function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  const count = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  // 0xffff / 0xffffffff mean zip64, which Craig recordings within these limits never need.
  if (count === 0xffff || directoryOffset === 0xffffffff || directoryOffset + directorySize > eocd) throw badZip();

  const entries: ZipEntry[] = [];
  let cursor = directoryOffset;
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > eocd || view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) throw badZip();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;

    const encrypted = (flags & 1) !== 0;
    if (encrypted || localOffset + 30 > directoryOffset || view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw badZip();
    }
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > directoryOffset) throw badZip();
    entries.push({ name, method, localOffset, dataStart, dataEnd });
  }

  const byOffset = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  for (let i = 1; i < byOffset.length; i += 1) {
    if (byOffset[i].localOffset < byOffset[i - 1].dataEnd) throw badZip();
  }
  return entries;
}

function findEndOfCentralDirectory(view: DataView): number {
  const last = view.byteLength - EOCD_MIN_LENGTH;
  for (let offset = last; offset >= 0 && offset >= last - MAX_ZIP_COMMENT; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) return offset;
  }
  throw badZip();
}

async function writeChunks(path: string, chunks: Uint8Array[]): Promise<void> {
  const file = await open(path, 'w');
  try {
    for (const chunk of chunks) await file.write(chunk);
  } finally {
    await file.close();
  }
}

function tooLarge(maxBytes: number): MeetingUserError {
  return new MeetingUserError(`녹음 트랙을 풀면 ${Math.round(maxBytes / MiB)}MiB를 넘어서 처리할 수 없어요.`);
}
