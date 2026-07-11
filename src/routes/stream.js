import { Router } from 'express';
import { config } from '../config.js';
import { streamFromR2 } from '../services/r2.js';

export const streamRouter = Router();

// GET /api/stream/* — proxy HLS files from R2
// Captures the full key path after /api/stream/
streamRouter.get('/stream/:key(.*)', async (req, res) => {
  try {
    const key = req.params.key;

    // Parse Range header for byte-range requests (essential for HLS .ts segments)
    const commandInput = {
      Bucket: config.r2.bucketName,
      Key: key,
    };

    if (req.headers.range) {
      commandInput.Range = req.headers.range;
    }

    const result = await streamFromR2(commandInput);

    // Set content type based on file extension
    const ext = key.split('.').pop()?.toLowerCase();
    const mimeTypes = {
      'm3u8': 'application/vnd.apple.mpegurl',
      'ts': 'video/mp2t',
      'json': 'application/json',
    };
    res.set('Content-Type', mimeTypes[ext] || 'application/octet-stream');
    res.set('Accept-Ranges', 'bytes');

    if (result.statusCode === 206 || result.contentRange) {
      res.status(206);
      res.set('Content-Range', result.contentRange);
      res.set('Content-Length', result.contentLength);
    } else if (result.contentLength) {
      res.set('Content-Length', result.contentLength);
    }

    // Stream the response body to the client
    result.body.pipe(res);
  } catch (err) {
    if (err.name === 'NoSuchKey') {
      return res.status(404).json({ error: 'File not found' });
    }
    console.error('Stream proxy error:', err.message);
    res.status(500).json({ error: 'Streaming failed' });
  }
});
