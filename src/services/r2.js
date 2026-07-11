import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { config } from '../config.js';

const s3 = new S3Client({
  region: 'auto',
  endpoint: config.r2.endpoint,
  credentials: {
    accessKeyId: config.r2.accessKeyId,
    secretAccessKey: config.r2.secretAccessKey,
  },
});

/**
 * Verify R2 connectivity by listing the bucket with MaxKeys=1.
 * Gives a clear error message if credentials or config are wrong.
 */
export async function checkR2Connection() {
  try {
    await s3.send(new ListObjectsV2Command({
      Bucket: config.r2.bucketName,
      MaxKeys: 1,
    }));
    console.log('R2: connected');
  } catch (err) {
    const details = err.name === 'AccessDenied'
      ? 'Access denied — check your R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY'
      : err.name === 'NoSuchBucket'
        ? `Bucket "${config.r2.bucketName}" does not exist — check R2_BUCKET_NAME`
        : err.message;
    throw new Error(`R2 connection failed: ${details}`);
  }
}

/**
 * Stream an object from R2. Returns raw response with body stream,
 * content range, and status code — suitable for piping to an HTTP response.
 * @param {import('@aws-sdk/client-s3').GetObjectCommandInput} input
 * @returns {Promise<{body: import('stream').Readable, statusCode: number, contentLength: number, contentRange: string}>}
 */
export async function streamFromR2(input) {
  const result = await s3.send(new GetObjectCommand(input));
  return {
    body: result.Body,
    statusCode: result.$metadata.httpStatusCode,
    contentLength: result.ContentLength,
    contentRange: result.ContentRange,
  };
}

const MIME_TYPES = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.json': 'application/json',
};

function getContentType(filename) {
  for (const [ext, mime] of Object.entries(MIME_TYPES)) {
    if (filename.endsWith(ext)) return mime;
  }
  return 'application/octet-stream';
}

/**
 * Upload a single file to R2.
 * @param {string} key - Object key in the bucket
 * @param {Buffer|string} body - File content
 * @param {string} contentType - MIME type
 * @returns {Promise<string>} Public URL of the uploaded file
 */
export async function uploadFile(key, body, contentType) {
  await s3.send(new PutObjectCommand({
    Bucket: config.r2.bucketName,
    Key: key,
    Body: body,
    ContentType: contentType,
  }));
  return `${config.r2.publicUrl}/${key}`;
}

/**
 * Recursively walk a directory yielding full paths of all files.
 */
async function* walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isFile()) {
      yield fullPath;
    } else if (entry.isDirectory()) {
      yield* walk(fullPath);
    }
  }
}

/**
 * Recursively upload all files from a local directory to R2 under a prefix.
 * @param {string} localDir - Absolute path to local directory
 * @param {string} r2Prefix - Prefix (folder) in the R2 bucket
 * @returns {Promise<string[]>} Array of public URLs
 */
export async function uploadDirectory(localDir, r2Prefix) {
  const urls = [];
  for await (const localPath of walk(localDir)) {
    const relPath = relative(localDir, localPath);
    const body = await readFile(localPath);
    const key = `${r2Prefix}/${relPath}`;
    const url = await uploadFile(key, body, getContentType(relPath));
    urls.push(url);
    console.log(`  Uploaded: ${key}`);
  }
  return urls;
}

/**
 * List all video IDs by enumerating the videos/ prefix with a delimiter.
 * @returns {Promise<string[]>} Array of video ID strings
 */
export async function listVideoPrefixes() {
  const result = await s3.send(new ListObjectsV2Command({
    Bucket: config.r2.bucketName,
    Prefix: 'videos/',
    Delimiter: '/',
  }));

  if (!result.CommonPrefixes) return [];

  return result.CommonPrefixes.map((p) => {
    // Prefix is "videos/{videoId}/" — extract the videoId
    const parts = p.Prefix.split('/');
    return parts[1]; // "videos" is [0], videoId is [1]
  }).filter(Boolean);
}

/**
 * Fetch a JSON object from R2 and parse it.
 * @param {string} key - Object key in the bucket
 * @returns {Promise<object>} Parsed JSON
 */
export async function getJsonObject(key) {
  const result = await s3.send(new GetObjectCommand({
    Bucket: config.r2.bucketName,
    Key: key,
  }));

  const body = await result.Body.transformToString('utf-8');
  return JSON.parse(body);
}
