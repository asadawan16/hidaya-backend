import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

/**
 * Where class audio recordings live (Dec 2026): their OWN private bucket,
 * RECORDING_S3_BUCKET + RECORDING_S3_REGION + RECORDING_AWS_ACCESS_KEY_ID /
 * RECORDING_AWS_SECRET_ACCESS_KEY (production: hidaya-class-recordings-463640638329
 * in eu-central-1, an IAM user limited to class-recordings/). Never the uploads
 * bucket: children's class audio must not land next to blog images, so without
 * these variables recording is "not set up" (503). Files go under
 * `class-recordings/`; the bucket's 31-day lifecycle rule on that prefix is the
 * safety net behind the retention job.
 *
 * Links are signed on demand (upload: 15 min, listening: 10 min) and never
 * stored, so nothing in the database goes stale when a file is deleted.
 * Tests swap the whole store with setRecordingStoreForTests().
 *
 * Links are path-style (s3.<region>.amazonaws.com/<bucket>/<key>): from
 * Pakistani lines (Dec 2026) the bucket's own host name,
 * <bucket>.s3.eu-central-1.amazonaws.com, has its TLS handshake reset, so
 * recordings would not play in the office while the same file loads fine
 * through the regional host.
 */
export const RECORDING_PREFIX = 'class-recordings/'

function settings() {
  return {
    bucket: process.env.RECORDING_S3_BUCKET || '',
    region: process.env.RECORDING_S3_REGION || '',
    accessKeyId: process.env.RECORDING_AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.RECORDING_AWS_SECRET_ACCESS_KEY,
  }
}

let client = null
let clientKey = ''
function s3() {
  const c = settings()
  const k = [c.region, c.accessKeyId].join('|')
  if (!client || clientKey !== k) {
    client = new S3Client({ region: c.region, forcePathStyle: true, credentials: c.accessKeyId ? { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } : undefined })
    clientKey = k
  }
  return client
}

const realStore = {
  configured: () => { const c = settings(); return Boolean(c.bucket && c.region && c.accessKeyId && c.secretAccessKey) },
  presignPut: (key, contentType = 'audio/ogg') => getSignedUrl(s3(), new PutObjectCommand({ Bucket: settings().bucket, Key: key, ContentType: contentType }), { expiresIn: 15 * 60 }),
  presignGet: (key) => getSignedUrl(s3(), new GetObjectCommand({ Bucket: settings().bucket, Key: key, ResponseContentType: 'audio/ogg' }), { expiresIn: 10 * 60 }),
  remove: async (key) => { await s3().send(new DeleteObjectCommand({ Bucket: settings().bucket, Key: key })) },
}

let store = realStore
export const recordingStore = () => store
export function setRecordingStoreForTests(s) { store = s || realStore }
