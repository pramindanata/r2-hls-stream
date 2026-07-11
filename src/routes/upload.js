import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { transcodeToHLS } from '../services/transcoder.js';
import { uploadDirectory, uploadFile } from '../services/r2.js';
import { config } from '../config.js';

const tempDir = join(import.meta.dirname, '..', '..', 'temp');

// Configure multer for MP4 uploads
const upload = multer({
  dest: tempDir,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
  fileFilter: (_req, file, cb) => {
    const isMp4 = file.mimetype === 'video/mp4' ||
                  file.originalname.toLowerCase().endsWith('.mp4');
    if (!isMp4) {
      return cb(new Error('Only MP4 files are allowed'), false);
    }
    cb(null, true);
  },
});

export const uploadRouter = Router();

// POST /api/upload
uploadRouter.post('/upload', upload.single('video'), async (req, res) => {
  let videoId = null;

  try {
    // Validate file presence
    if (!req.file) {
      return res.status(400).json({ error: 'No video file uploaded' });
    }

    // Validate title
    const title = (req.body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Title is required' });
    }

    // Double-check MIME type (belt and suspenders)
    if (req.file.mimetype !== 'video/mp4' &&
        !req.file.originalname.toLowerCase().endsWith('.mp4')) {
      return res.status(400).json({ error: 'Only MP4 files are allowed' });
    }

    videoId = randomUUID();
    const videoDir = join(tempDir, videoId);
    const outputDir = join(videoDir, 'output');
    const inputFile = join(videoDir, 'input.mp4');

    // Set up temp directory structure
    await mkdir(videoDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });

    // Move uploaded file to video dir
    await rename(req.file.path, inputFile);

    console.log(`[${videoId}] Upload received: "${title}" (${req.file.originalname})`);

    // Step 1: Transcode to HLS
    await transcodeToHLS(inputFile, outputDir, videoId);

    // Step 2: Upload HLS files to R2
    console.log(`[${videoId}] Uploading HLS files to R2...`);
    await uploadDirectory(outputDir, `videos/${videoId}`);

    // Step 3: Create and upload metadata
    const metadata = {
      videoId,
      title,
      originalFilename: req.file.originalname,
      uploadDate: new Date().toISOString(),
    };

    await uploadFile(
      `videos/${videoId}/metadata.json`,
      JSON.stringify(metadata, null, 2),
      'application/json',
    );

    console.log(`[${videoId}] Upload complete`);

    // Clean up temp directory
    await rm(videoDir, { recursive: true, force: true });

    // Return success
    res.status(201).json({
      videoId,
      title,
      originalFilename: req.file.originalname,
      uploadDate: metadata.uploadDate,
      masterPlaylistUrl: `${config.r2.publicUrl}/videos/${videoId}/master.m3u8`,
    });
  } catch (err) {
    console.error(`[${videoId || 'unknown'}] Upload error:`, err.message);

    // Clean up temp files on error
    if (videoId) {
      try {
        await rm(join(tempDir, videoId), { recursive: true, force: true });
      } catch (_) { /* best effort */ }
    }

    res.status(500).json({
      error: err.message || 'Video processing failed',
    });
  }
});

// Multer error handling — catches file size and type errors from the middleware
uploadRouter.use((err, _req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large (max 500MB)' });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});
