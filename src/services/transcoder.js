import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Check if ffmpeg is installed and available on PATH.
 * @returns {Promise<void>} Resolves if ffmpeg is available, rejects otherwise
 */
export function checkFfmpeg() {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-version'], { stdio: 'pipe' });
    proc.on('error', () => {
      reject(new Error(
        'ffmpeg is not installed or not on PATH.\n' +
        'Install it with: sudo apt install ffmpeg (Ubuntu) or brew install ffmpeg (macOS)',
      ));
    });
    proc.on('close', (code) => {
      if (code === 0) {
        console.log('ffmpeg: available');
        resolve();
      } else {
        reject(new Error('ffmpeg exited with code ' + code));
      }
    });
  });
}

/**
 * Transcode an MP4 file to HLS with 360p and 720p variants.
 * Uses ffmpeg with filter_complex for simultaneous multi-resolution encoding.
 *
 * @param {string} inputPath - Absolute path to source MP4 file
 * @param {string} outputDir - Absolute path for HLS output
 * @param {string} videoId - UUID for the video (for logging)
 * @returns {Promise<{outputDir: string, masterPlaylistPath: string}>}
 */
export function transcodeToHLS(inputPath, outputDir, videoId) {
  return new Promise(async (resolve, reject) => {
    // Create variant subdirectories
    await mkdir(join(outputDir, '360p'), { recursive: true });
    await mkdir(join(outputDir, '720p'), { recursive: true });

    const args = [
      '-i', inputPath,
      '-filter_complex',
      '[0:v]split=2[v360][v720];[v360]scale=-2:360[v360out];[v720]scale=-2:720[v720out]',
      '-map', '[v360out]', '-map', '[v720out]',
      '-map', '0:a:0', '-map', '0:a:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-threads', '4',
      '-c:a', 'aac',
      '-b:v:0', '800k', '-maxrate:v:0', '856k', '-bufsize:v:0', '1200k',
      '-b:v:1', '2800k', '-maxrate:v:1', '2996k', '-bufsize:v:1', '4200k',
      '-b:a:0', '96k',
      '-b:a:1', '128k',
      '-flags', '+cgop',
      '-g', '48',
      '-hls_time', '6',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', `${outputDir}/%v/data_%03d.ts`,
      '-var_stream_map', 'v:0,a:0 v:1,a:1',
      '-master_pl_name', 'master.m3u8',
      `${outputDir}/%v/playlist.m3u8`,
      '-progress', 'pipe:1',
      '-nostats',
    ];

    console.log(`[${videoId}] Starting ffmpeg transcode...`);

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let lastProgress = '';
    proc.stdout.on('data', (data) => {
      lastProgress += data.toString();
      // Parse progress: look for "out_time=" lines
      const match = lastProgress.match(/out_time=(\d+):(\d+):(\d+)/);
      if (match) {
        const hours = parseInt(match[1], 10);
        const mins = parseInt(match[2], 10);
        const secs = parseInt(match[3], 10);
        const total = hours * 3600 + mins * 60 + secs;
        console.log(`[${videoId}] Transcode progress: ${total}s encoded`);
        lastProgress = '';
      }
    });

    let stderr = '';
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code === 0) {
        console.log(`[${videoId}] Transcode complete`);
        resolve({
          outputDir,
          masterPlaylistPath: join(outputDir, 'master.m3u8'),
        });
      } else {
        // Log last few lines of stderr for debugging
        const lines = stderr.split('\n').slice(-10).join('\n');
        reject(new Error(`ffmpeg exited with code ${code}:\n${lines}`));
      }
    });
  });
}
