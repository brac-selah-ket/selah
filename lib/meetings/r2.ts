import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { MeetingStorageConfig } from './config';

let cachedClient: S3Client | null = null;

// Not the lib/storage client: meeting audio may live in R2_MEETING_BUCKET_NAME, and lib/storage has no read.
function getClient({ r2 }: MeetingStorageConfig): S3Client {
  cachedClient ??= new S3Client({
    region: 'auto',
    endpoint: `https://${r2.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
  });
  return cachedClient;
}

export async function putMeetingAudio(storage: MeetingStorageConfig, key: string, body: Uint8Array): Promise<void> {
  await getClient(storage).send(
    new PutObjectCommand({ Bucket: storage.bucketName, Key: key, Body: body, ContentType: 'audio/flac' }),
  );
}

export async function readMeetingAudio(storage: MeetingStorageConfig, key: string): Promise<Uint8Array> {
  const object = await getClient(storage).send(new GetObjectCommand({ Bucket: storage.bucketName, Key: key }));
  if (!object.Body) {
    throw new Error(`Meeting audio chunk ${key} has no body`);
  }
  return object.Body.transformToByteArray();
}

export async function deleteMeetingAudio(storage: MeetingStorageConfig, key: string): Promise<void> {
  await getClient(storage).send(new DeleteObjectCommand({ Bucket: storage.bucketName, Key: key }));
}
