import { Router } from 'express';
import { listVideoPrefixes, getJsonObject } from '../services/r2.js';
import { config } from '../config.js';

export const videosRouter = Router();

// GET /api/videos — list all uploaded videos
videosRouter.get('/videos', async (_req, res) => {
  try {
    const videoIds = await listVideoPrefixes();

    // Fetch metadata for each video
    const videos = [];
    for (const videoId of videoIds) {
      try {
        const meta = await getJsonObject(`videos/${videoId}/metadata.json`);
        videos.push({
          videoId: meta.videoId || videoId,
          title: meta.title,
          originalFilename: meta.originalFilename,
          uploadDate: meta.uploadDate,
          masterPlaylistUrl: `${config.r2.publicUrl}/videos/${videoId}/master.m3u8`,
        });
      } catch (err) {
        // Skip videos with missing/broken metadata
        console.error(`Failed to read metadata for ${videoId}:`, err.message);
      }
    }

    // Sort newest first
    videos.sort((a, b) => new Date(b.uploadDate) - new Date(a.uploadDate));

    res.json(videos);
  } catch (err) {
    console.error('Failed to list videos:', err.message);
    res.status(500).json({ error: 'Failed to list videos' });
  }
});

// GET /api/videos/:id — get a single video's details
videosRouter.get('/videos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const meta = await getJsonObject(`videos/${id}/metadata.json`);

    res.json({
      videoId: meta.videoId || id,
      title: meta.title,
      originalFilename: meta.originalFilename,
      uploadDate: meta.uploadDate,
      masterPlaylistUrl: `${config.r2.publicUrl}/videos/${id}/master.m3u8`,
      variants: {
        '360p': `${config.r2.publicUrl}/videos/${id}/360p/playlist.m3u8`,
        '720p': `${config.r2.publicUrl}/videos/${id}/720p/playlist.m3u8`,
      },
    });
  } catch (err) {
    if (err.name === 'NoSuchKey') {
      return res.status(404).json({ error: 'Video not found' });
    }
    console.error(`Failed to get video ${req.params.id}:`, err.message);
    res.status(500).json({ error: 'Failed to get video details' });
  }
});
