import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { readFile } from 'node:fs/promises';
import { glob } from 'node:fs/promises';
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
 * Recursively upload all files from a local directory to R2 under a prefix.
 * @param {string} localDir - Absolute path to local directory
 * @param {string} r2Prefix - Prefix (folder) in the R2 bucket
 * @returns {Promise<string[]>} Array of public URLs
 */
export async function uploadDirectory(localDir, r2Prefix) {
  const urls = [];
  for await (const entry of glob('**/*', { cwd: localDir })) {
    const localPath = join(localDir, entry);
    const body = await readFile(localPath);
    const key = `${r2Prefix}/${entry}`;
    const url = await uploadFile(key, body, getContentType(entry));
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
