import express from 'express';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from './config.js';
import { checkFfmpeg } from './services/transcoder.js';
import { checkR2Connection } from './services/r2.js';
import { uploadRouter } from './routes/upload.js';
import { videosRouter } from './routes/videos.js';
import { streamRouter } from './routes/stream.js';

const app = express();

// Ensure temp directory exists
const tempDir = join(import.meta.dirname, '..', 'temp');
await mkdir(tempDir, { recursive: true });

// Middleware
app.use(express.json());

// Serve static files from public/
app.use(express.static(join(import.meta.dirname, 'public')));

// API routes
app.use('/api', uploadRouter);
app.use('/api', videosRouter);
app.use('/api', streamRouter);

// Global error handler
app.use((err, _req, res, _next) => {
  // multer file size error
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File too large (max 500MB)' });
  }
  // multer invalid file type
  if (err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Unexpected file field' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// Startup
try {
  await checkFfmpeg();
  await checkR2Connection();
  app.listen(config.port, () => {
    console.log(`Server running at http://localhost:${config.port}`);
  });
} catch (err) {
  console.error('Startup check failed:', err.message);
  process.exit(1);
}
