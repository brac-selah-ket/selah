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

export async function putMeetingAudio(
  storage: MeetingStorageConfig,
  key: string,
  body: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  const command = new PutObjectCommand({ Bucket: storage.bucketName, Key: key, Body: body, ContentType: 'audio/flac' });
  await untilAborted(getClient(storage).send(command, { abortSignal: signal }), signal);
}

export async function readMeetingAudio(storage: MeetingStorageConfig, key: string, signal: AbortSignal): Promise<Uint8Array> {
  const command = new GetObjectCommand({ Bucket: storage.bucketName, Key: key });
  const object = await untilAborted(getClient(storage).send(command, { abortSignal: signal }), signal);
  if (!object.Body) {
    throw new Error(`Meeting audio chunk ${key} has no body`);
  }
  const body = object.Body as typeof object.Body & { destroy?: () => void };
  signal.addEventListener('abort', () => body.destroy?.(), { once: true });
  return untilAborted(body.transformToByteArray(), signal);
}

export async function deleteMeetingAudio(storage: MeetingStorageConfig, key: string, signal: AbortSignal): Promise<void> {
  const command = new DeleteObjectCommand({ Bucket: storage.bucketName, Key: key });
  await untilAborted(getClient(storage).send(command, { abortSignal: signal }), signal);
}

/** Settles with `work`, or rejects as soon as `signal` aborts even if `work` never settles. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
