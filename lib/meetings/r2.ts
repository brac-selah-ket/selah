import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { MeetingStorageConfig } from './config';
import { MeetingRequestError } from './errors';
import { MAX_CHUNK_WAV_BYTES } from './wav';

export const UPLOAD_URL_TTL_SECONDS = 10 * 60;
export const MEETING_AUDIO_CONTENT_TYPE = 'audio/wav';

let cachedClient: S3Client | null = null;

// A separate client from lib/storage: with the SDK's default checksum mode the
// presigned URL carries the CRC32 of an empty body, which a browser PUT of the
// real audio can never match.
function getClient({ r2 }: MeetingStorageConfig): S3Client {
  cachedClient ??= new S3Client({
    region: 'auto',
    endpoint: `https://${r2.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return cachedClient;
}

/** Signs content type and length, so R2 refuses any other file than the one declared. */
export async function createMeetingAudioUploadUrl(
  storage: MeetingStorageConfig,
  key: string,
  byteLength: number,
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: storage.bucketName,
    Key: key,
    ContentType: MEETING_AUDIO_CONTENT_TYPE,
    ContentLength: byteLength,
  });

  return getSignedUrl(getClient(storage), command, {
    expiresIn: UPLOAD_URL_TTL_SECONDS,
    signableHeaders: new Set(['content-type', 'content-length']),
  });
}

export async function readMeetingAudio(storage: MeetingStorageConfig, key: string): Promise<Uint8Array> {
  const object = await getClient(storage).send(new GetObjectCommand({ Bucket: storage.bucketName, Key: key }));
  if ((object.ContentLength ?? 0) > MAX_CHUNK_WAV_BYTES) {
    throw new MeetingRequestError('올라온 조각이 너무 커요. 다시 시도해 주세요.');
  }
  if (!object.Body) {
    throw new MeetingRequestError('올라온 조각을 찾지 못했어요. 다시 시도해 주세요.');
  }
  return object.Body.transformToByteArray();
}

export async function deleteMeetingAudio(storage: MeetingStorageConfig, key: string): Promise<void> {
  await getClient(storage).send(new DeleteObjectCommand({ Bucket: storage.bucketName, Key: key }));
}
