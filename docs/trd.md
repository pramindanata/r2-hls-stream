# Technical Requirements Document: R2 Video Upload & HLS Streaming App

## 1. Overview

A simple Node.js v24 web application for uploading MP4 videos, converting them to HLS format (360p + 720p variants), storing all assets in a Cloudflare R2 bucket, and streaming them back via HLS.js in the browser. The frontend is pure HTML/CSS/JS with zero build steps. Videos are publicly accessible via the R2 `r2.dev` subdomain — no presigned URLs needed.

### Core Features
1. **Upload Video** — Accept MP4 file via multipart form, transcode to HLS, upload to R2
2. **List Videos** — Show all uploaded videos with metadata (no pagination)
3. **Stream Video** — Play video in browser via HLS.js with quality switching (360p / 720p / Auto)

---

## 2. Architecture

```
┌──────────────┐     ┌─────────────────────────────────────┐     ┌──────────────┐
│   Browser    │────▶│         Node.js v24 (Express)         │────▶│  Cloudflare   │
│              │     │                                      │     │     R2        │
│  index.html  │     │  POST /api/upload  ──▶ ffmpeg (HLS)  │     │              │
│  player.html │     │  GET  /api/videos  ──▶ ListObjectsV2 │     │ videos/{id}/ │
│  hls.js CDN  │     │  GET  /api/videos/:id                │     │   master.m3u8│
│              │◀────│                                      │◀────│   360p/*.ts  │
└──────────────┘     └─────────────────────────────────────┘     │   720p/*.ts  │
      │                                                          └──────────────┘
      │  HLS streaming (direct from R2 public URL, not proxied)       │
      └───────────────────────────────────────────────────────────────┘
```

**Key architecture decisions:**
- HLS files are served **directly from R2** (not proxied through Node.js) — the browser fetches `.m3u8` and `.ts` from `https://pub-<hash>.r2.dev/videos/{id}/...`
- Node.js only handles upload processing and metadata APIs
- Upload flow: Browser → Express (multer to disk) → ffmpeg (spawn) → R2 (PutObject) → cleanup temp

---

## 3. Technology Stack

| Component | Technology | Rationale |
|-----------|-----------|-----------|
| Runtime | Node.js v24 | Required by spec; ESM stable, `--env-file` stable, `import.meta.dirname`, built-in `glob` |
| HTTP Server | Express 4.x | Standard, lightweight, well-known API |
| Module System | ESM (`"type": "module"`) | Node.js v24 has first-class ESM support; `import.meta.dirname` replaces `__dirname` |
| File Upload | multer | Handles multipart/form-data, writes to disk for ffmpeg processing |
| R2 SDK | @aws-sdk/client-s3 v3 | R2 is S3-compatible; v3 is modular and tree-shakeable |
| Video Transcoding | ffmpeg CLI (spawn) | Most reliable approach; fluent-ffmpeg is deprecated as of May 2025 |
| Frontend | Pure HTML/CSS/JS | No build step, no framework overhead |
| HLS Playback | hls.js v1.x (CDN) | Industry standard for HLS in non-Safari browsers |
| Video IDs | crypto.randomUUID() | Built into Node.js, no `uuid` package needed |
| Env Config | `--env-file=.env` | Stable in Node.js v24, no `dotenv` package needed |

### npm Dependencies
```
express
multer
@aws-sdk/client-s3
```

**That's it — only 3 production dependencies.**

---

## 4. Environment Configuration

### `.env` File

| Variable | Description | Example |
|----------|-------------|---------|
| `R2_ACCOUNT_ID` | Cloudflare account ID | `abc123...` |
| `R2_ACCESS_KEY_ID` | R2 API access key | `abc123...` |
| `R2_SECRET_ACCESS_KEY` | R2 API secret key | `xyz789...` |
| `R2_BUCKET_NAME` | R2 bucket name | `my-videos` |
| `R2_PUBLIC_URL` | Public r2.dev URL | `https://pub-abc123.r2.dev` |
| `PORT` | HTTP server port (optional) | `3000` (default) |

### `src/config.js` Specification
- Read all values from `process.env` (populated by `--env-file`)
- Validate that all required R2 variables are present; throw descriptive error if missing
- Export a frozen config object:

```js
export const config = Object.freeze({
  port: parseInt(process.env.PORT, 10) || 3000,
  r2: {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucketName: process.env.R2_BUCKET_NAME,
    publicUrl: process.env.R2_PUBLIC_URL.replace(/\/$/, ''), // strip trailing slash
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  },
});
```

### Startup Command
```bash
node --env-file=.env src/index.js
```

---

## 5. R2 Service Layer

### File: `src/services/r2.js`

### S3Client Initialization
```js
import { S3Client } from '@aws-sdk/client-s3';
// config:
//   region: 'auto'
//   endpoint: config.r2.endpoint
//   credentials: { accessKeyId, secretAccessKey }
```

### Exported Functions

#### `uploadFile(key, body, contentType)`
- Wrap `body` (Buffer or string) with `PutObjectCommand`
- Set `ContentType` to the provided MIME type
- Set `Bucket` to `config.r2.bucketName`
- Return the public URL: `${config.r2.publicUrl}/${key}`
- Do **not** set ACL headers — R2 doesn't support them

#### `uploadDirectory(localDir, r2Prefix)`
- Use Node.js v24 built-in `fs.glob` to list all files recursively: `glob('**/*', { cwd: localDir })`
- For each file:
  - Read as Buffer
  - Detect MIME type from extension: `.m3u8` → `application/vnd.apple.mpegurl`, `.ts` → `video/mp2t`, `.json` → `application/json`
  - Upload to `${r2Prefix}/${relativePath}` using `uploadFile()`
- Return array of uploaded public URLs

#### `listVideoPrefixes()`
- Use `ListObjectsV2Command` with:
  - `Prefix: 'videos/'`
  - `Delimiter: '/'`
- Extract `CommonPrefixes` array → each `Prefix` is `videos/{videoId}/`
- Extract `videoId` from each prefix by splitting on `/`
- Return array of video IDs (strings)

#### `getJsonObject(key)`
- Use `GetObjectCommand` with the given key
- Read response body stream to string
- Parse as JSON and return
- Throw if key not found (NoSuchKey)

---

## 6. HLS Transcoder Service

### File: `src/services/transcoder.js`

### ffmpeg Availability Check
```js
export async function checkFfmpeg() {
  // spawn: ffmpeg -version
  // resolve if exit code 0, reject with "ffmpeg is not installed" otherwise
}
```

### `transcodeToHLS(inputPath, outputDir, videoId)`

#### Input
- `inputPath` — absolute path to source MP4 file
- `outputDir` — absolute path to temp output directory (e.g., `temp/{videoId}/output`)
- `videoId` — UUID string for the video

#### Output Directory Structure (produced by ffmpeg)
```
{outputDir}/
  master.m3u8
  360p/
    playlist.m3u8
    data_000.ts
    data_001.ts
    ...
  720p/
    playlist.m3u8
    data_000.ts
    data_001.ts
    ...
```

#### ffmpeg Command
```
ffmpeg -i {inputPath} \
  -filter_complex "[0:v]split=2[v360][v720];[v360]scale=-2:360[v360out];[v720]scale=-2:720[v720out]" \
  -map "[v360out]" -map "[v720out]" -map 0:a:0 -map 0:a:0 \
  -c:v libx264 -c:a aac \
  -b:v:0 800k -maxrate:v:0 856k -bufsize:v:0 1200k \
  -b:v:1 2800k -maxrate:v:1 2996k -bufsize:v:1 4200k \
  -b:a:0 96k -b:a:1 128k \
  -flags +cgop -g 48 \
  -hls_time 6 -hls_playlist_type vod \
  -hls_segment_filename "{outputDir}/%v/data_%03d.ts" \
  -var_stream_map "v:0,a:0 v:1,a:1" \
  -master_pl_name "master.m3u8" \
  "{outputDir}/%v/playlist.m3u8"
```

#### Encoding Parameters Explained

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Scale 360p | `-2:360` | Auto width to maintain aspect ratio, height forced to 360 |
| Scale 720p | `-2:720` | Auto width, height forced to 720 |
| 360p video bitrate | 800k | Adequate for SD quality |
| 720p video bitrate | 2800k | Good for HD quality |
| Segment duration | 6 seconds | Apple's recommended sweet spot |
| GOP size | 48 frames (~2s at 24fps) | Ensures segments start on keyframes |
| Closed GOP | `+cgop` | Required for clean segment boundaries |
| Playlist type | `vod` | Marks as Video-on-Demand (static content) |

#### Implementation Details
- Use `child_process.spawn()` (NOT `exec` — avoid buffering large stderr)
- Create output directories (`360p/`, `720p/`) before spawning ffmpeg
- Track progress by parsing stderr for `time=` pattern; log progress every ~10%
- Resolve with `{ outputDir, masterPlaylistPath }` on exit code 0
- Reject with stderr content on non-zero exit code
- Wrap in a Promise

---

## 7. API Routes

### 7.1 Upload Route — `POST /api/upload`

**File:** `src/routes/upload.js`

#### multer Configuration
- `dest`: `temp/` (relative to project root)
- `limits.fileSize`: `500 * 1024 * 1024` (500 MB)
- `fileFilter`: accept only `video/mp4` MIME type and `.mp4` extension

#### Request
- Content-Type: `multipart/form-data`
- Fields:
  - `video` (file, required) — the MP4 file
  - `title` (string, required) — display title for the video

#### Processing Flow
1. Receive file via multer → saved to `temp/{random-name}.mp4`
2. Validate file exists and is MP4 (MIME type `video/mp4`)
3. Generate video ID: `crypto.randomUUID()`
4. Create temp working directory: `temp/{videoId}/`
5. Move uploaded file to: `temp/{videoId}/input.mp4`
6. Create output subdirectory: `temp/{videoId}/output/`
7. Call `transcodeToHLS('temp/{videoId}/input.mp4', 'temp/{videoId}/output', videoId)`
8. Upload all output files to R2: `uploadDirectory('temp/{videoId}/output', 'videos/{videoId}')`
9. Create metadata object:
   ```json
   {
     "videoId": "...",
     "title": "...",
     "originalFilename": "my-video.mp4",
     "uploadDate": "2026-07-11T12:00:00.000Z"
   }
   ```
10. Upload metadata as `videos/{videoId}/metadata.json` via `uploadFile()`
11. Clean up temp directory (`temp/{videoId}/`)
12. Return 201 JSON response

#### Success Response (201)
```json
{
  "videoId": "550e8400-e29b-41d4-a716-446655440000",
  "title": "My Vacation Video",
  "originalFilename": "vacation.mp4",
  "uploadDate": "2026-07-11T12:00:00.000Z",
  "masterPlaylistUrl": "https://pub-abc123.r2.dev/videos/550e8400.../master.m3u8"
}
```

#### Error Responses
- `400` — No file uploaded, invalid file type, missing title
- `413` — File exceeds 500MB limit
- `500` — ffmpeg failure, R2 upload failure, or temp file error
- On any error: clean up temp files for this videoId

---

### 7.2 Video List Route — `GET /api/videos`

**File:** `src/routes/videos.js`

#### Processing Flow
1. Call `listVideoPrefixes()` → get array of video IDs
2. For each video ID, fetch `videos/{videoId}/metadata.json` from R2
3. Build response array with `masterPlaylistUrl` derived from `R2_PUBLIC_URL`
4. Sort by `uploadDate` descending (newest first)
5. Return 200 JSON response

#### Success Response (200)
```json
[
  {
    "videoId": "550e8400-...",
    "title": "My Vacation Video",
    "originalFilename": "vacation.mp4",
    "uploadDate": "2026-07-11T12:00:00.000Z",
    "masterPlaylistUrl": "https://pub-abc123.r2.dev/videos/550e8400.../master.m3u8"
  }
]
```

#### Error Responses
- `500` — R2 listing or fetch failure

---

### 7.3 Video Detail Route — `GET /api/videos/:id`

**File:** `src/routes/videos.js`

#### Processing Flow
1. Extract `id` from route params
2. Fetch `videos/{id}/metadata.json` from R2 via `getJsonObject()`
3. Build response with derived public URLs
4. Return 200 JSON response; 404 if metadata not found

#### Success Response (200)
```json
{
  "videoId": "550e8400-...",
  "title": "My Vacation Video",
  "originalFilename": "vacation.mp4",
  "uploadDate": "2026-07-11T12:00:00.000Z",
  "masterPlaylistUrl": "https://pub-abc123.r2.dev/videos/550e8400.../master.m3u8",
  "variants": {
    "360p": "https://pub-abc123.r2.dev/videos/550e8400.../360p/playlist.m3u8",
    "720p": "https://pub-abc123.r2.dev/videos/550e8400.../720p/playlist.m3u8"
  }
}
```

#### Error Responses
- `404` — Video ID not found in R2
- `500` — R2 fetch failure

---

## 8. Frontend

### 8.1 Main Page — `src/public/index.html`

**Layout:**
- Centered container (max-width: 900px)
- Header with app title "Video Stream"
- Upload card with:
  - File input (accept `.mp4`, styled with label as drop zone)
  - Title text input
  - Submit button
  - Progress bar (hidden by default, shown during upload)
- Video list section:
  - Grid of video cards (2-3 columns, responsive)
  - Each card shows: title, upload date, file name
  - Click navigates to `player.html?id={videoId}`
- Empty state message when no videos ("No videos uploaded yet")

### 8.2 Player Page — `src/public/player.html`

**Layout:**
- Back button (← Back to videos)
- Video title as heading
- `<video>` element (width: 100%, controls enabled)
- Resolution selector buttons: Auto | 360p | 720p
- Loading spinner while HLS initializes
- Error message area for playback failures

### 8.3 Styles — `src/public/style.css`

**Requirements:**
- CSS custom properties for colors (dark theme optional but consistent)
- Responsive: works on mobile (single column) and desktop (grid)
- Smooth transitions on hover for video cards
- Progress bar with animated width transition
- Loading spinner (CSS-only animation)
- Error state styling (red borders, error text)
- Video player takes full width, constrained aspect ratio

### 8.4 Frontend JavaScript — `src/public/app.js`

#### Main Page Logic
- **On page load:** `fetch('/api/videos')` → render video cards
- **Upload form submit:**
  - Use `XMLHttpRequest` (NOT `fetch`) — needed for `upload.onprogress` event
  - POST to `/api/upload` with `FormData`
  - `xhr.upload.onprogress` → update progress bar width
  - On load (2xx) → refresh video list, reset form
  - On error → show error message, hide progress bar
- **Client-side validation:**
  - File must be selected
  - Title must be non-empty
  - File extension must be `.mp4`

#### Player Page Logic
- **Read `videoId` from `URLSearchParams`**
- **Fetch `/api/videos/{videoId}`** to get metadata and master playlist URL
- **Initialize hls.js:**
  ```js
  if (Hls.isSupported()) {
    const hls = new Hls();
    hls.loadSource(masterPlaylistUrl);
    hls.attachMedia(videoElement);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      // Hide loading spinner
      // Populate quality selector
      videoElement.play();
    });
  } else if (videoElement.canPlayType('application/vnd.apple.mpegurl')) {
    // Safari native HLS
    videoElement.src = masterPlaylistUrl;
  }
  ```
- **Quality switching:**
  - `hls.levels` gives array of available qualities
  - `hls.currentLevel = index` for instant switch
  - `hls.currentLevel = -1` for auto
  - Highlight active quality button
- **Error handling:**
  ```js
  hls.on(Hls.Events.ERROR, (event, data) => {
    if (data.fatal) {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        showError('Network error — check your connection');
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else {
        hls.destroy();
        showError('Fatal playback error');
      }
    }
  });
  ```

#### hls.js CDN
Both pages include:
```html
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
```
The `@1` tag pins to latest v1.x release.

---

## 9. R2 Bucket Setup (Pre-Requisite)

### Object Structure
```
{bucket}/
  videos/
    {videoId}/
      metadata.json
      master.m3u8
      360p/
        playlist.m3u8
        data_000.ts
        data_001.ts
        ...
      720p/
        playlist.m3u8
        data_000.ts
        data_001.ts
        ...
```

### Required R2 Configuration
1. **Enable public access** via r2.dev subdomain (in Cloudflare Dashboard → R2 → Bucket → Settings → Public Access)
2. **Configure CORS** (in Cloudflare Dashboard → R2 → Bucket → Settings → CORS Policy):
   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["Content-Length", "Content-Range"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```
   This is essential — hls.js fetches `.m3u8` and `.ts` from the r2.dev origin (different from the Node.js server), so CORS must allow cross-origin reads and expose byte-range headers.

3. **Create API Token** with Object Read & Write permissions (Cloudflare Dashboard → R2 → Manage API Tokels)

---

## 10. File Structure

```
r2-stream/
├── package.json              # "type": "module", 3 deps
├── .env.example              # Template for R2 credentials
├── .gitignore                # node_modules, .env, temp/
├── temp/                     # Runtime temp directory (gitignored)
│   └── .gitkeep
├── src/
│   ├── index.js              # Express app, startup checks, route mounting
│   ├── config.js             # Env validation and config object
│   ├── routes/
│   │   ├── upload.js         # POST /api/upload (multer + transcode + R2 upload)
│   │   └── videos.js         # GET /api/videos, GET /api/videos/:id
│   ├── services/
│   │   ├── r2.js             # S3Client, uploadFile, uploadDirectory, listVideoPrefixes, getJsonObject
│   │   └── transcoder.js     # checkFfmpeg, transcodeToHLS (spawn ffmpeg)
│   └── public/
│       ├── index.html        # Main page: upload form + video list
│       ├── player.html       # Video player with hls.js
│       ├── style.css         # All styles (upload, cards, player, responsive)
│       └── app.js            # Frontend logic for both pages
```

---

## 11. `src/index.js` — Server Entry Point Specification

```js
import express from 'express';
import { config } from './config.js';
import { checkFfmpeg } from './services/transcoder.js';
// ... route imports

const app = express();

// Middleware
app.use(express.json());
app.use(express.static(/* src/public */));

// Routes
app.use('/api', uploadRouter);
app.use('/api', videosRouter);

// Global error handler
app.use((err, req, res, next) => {
  // multer errors (file too large, wrong type)
  // generic 500 fallback
});

// Startup
try {
  await checkFfmpeg();
  // Optionally: await checkR2Connection();
  app.listen(config.port, () => {
    console.log(`Server running at http://localhost:${config.port}`);
  });
} catch (err) {
  console.error('Startup check failed:', err.message);
  process.exit(1);
}
```

**Startup checks:**
- `checkFfmpeg()` — spawns `ffmpeg -version`, verifies exit code 0
- (Optional) `checkR2Connection()` — runs `ListObjectsV2Command` with `MaxKeys: 1` to verify credentials

---

## 12. Data Flow: Upload Sequence

```
1. Browser: User selects MP4 + enters title → clicks Upload
2. Browser: XHR sends multipart/form-data to POST /api/upload
3. Express/multer: Writes file to temp/<random>.mp4
4. Upload route: Validates file type, generates UUID
5. Upload route: Moves file to temp/{uuid}/input.mp4
6. Upload route: Creates temp/{uuid}/output/ directory
7. Transcoder: Spawns ffmpeg, converts MP4 → HLS
   - Output: temp/{uuid}/output/master.m3u8
   - Output: temp/{uuid}/output/360p/playlist.m3u8 + data_*.ts
   - Output: temp/{uuid}/output/720p/playlist.m3u8 + data_*.ts
8. R2 Service: uploadDirectory() uploads all output files to R2 → videos/{uuid}/
9. R2 Service: uploadFile() uploads metadata.json → videos/{uuid}/metadata.json
10. Upload route: Deletes temp/{uuid}/ (cleanup)
11. Express: Returns 201 JSON with videoId and public URL
12. Browser: Receives response, refreshes video list, clears form
```

## Data Flow: Stream Sequence

```
1. Browser: User clicks video card → navigates to player.html?id={uuid}
2. Browser: fetch GET /api/videos/{uuid}
3. Express: fetch videos/{uuid}/metadata.json from R2
4. Express: Returns JSON with masterPlaylistUrl
5. Browser: Initializes hls.js with masterPlaylistUrl
6. hls.js: Fetches master.m3u8 from R2 public URL (CORS)
7. hls.js: Parses master playlist, selects quality level (auto or manual)
8. hls.js: Fetches variant playlist.m3u8 from R2
9. hls.js: Fetches .ts segments sequentially from R2
10. Browser: Video plays in <video> element
```

---

## 13. Error Handling Matrix

| Scenario | Detection | Response |
|----------|-----------|----------|
| No file in upload | multer — no file attached | 400: "No video file uploaded" |
| Wrong file type | multer fileFilter or manual check | 400: "Only MP4 files are allowed" |
| File > 500MB | multer limits | 413: "File too large (max 500MB)" |
| Missing title | Manual check of req.body.title | 400: "Title is required" |
| ffmpeg not installed | Startup checkFfmpeg() | Exit with message: "ffmpeg is not installed. Run: sudo apt install ffmpeg" |
| ffmpeg transcode fails | spawn exit code ≠ 0 | 500: "Video transcoding failed" + cleanup temp |
| R2 credentials wrong | Any S3 operation throws | 500: "Storage service error" |
| R2 upload fails | PutObject throws | 500: "Failed to upload to storage" + cleanup temp |
| Video ID not found | getJsonObject throws NoSuchKey | 404: "Video not found" |
| hls.js network error | Hls.Events.ERROR (NETWORK_ERROR, fatal) | Show user-facing error in player |
| hls.js media error | Hls.Events.ERROR (MEDIA_ERROR, fatal) | Call hls.recoverMediaError() |
| Browser no HLS support | !Hls.isSupported() && !native | Show "Your browser does not support HLS playback" |

---

## 14. Prerequisites & Setup

### System Requirements
- **Node.js v24+** — for `--env-file`, ESM, `import.meta.dirname`, built-in `glob`, `crypto.randomUUID()`
- **ffmpeg** — install via package manager:
  ```bash
  # Ubuntu/Debian
  sudo apt install ffmpeg
  
  # macOS
  brew install ffmpeg
  ```

### R2 Setup Steps
1. In Cloudflare Dashboard → R2 → Create Bucket
2. Bucket Settings → Public Access → Enable `r2.dev` subdomain
3. Copy the `r2.dev` URL (e.g., `https://pub-abc123.r2.dev`)
4. Bucket Settings → CORS Policy → Add the CORS JSON from Section 9
5. Manage API Tokens → Create token with Object Read & Write → copy Access Key + Secret

### Project Setup Steps
```bash
# 1. Create project directory
mkdir r2-stream && cd r2-stream

# 2. Initialize package.json
npm init -y
# Then edit: add "type": "module", add start script, add dependencies

# 3. Install dependencies
npm install express multer @aws-sdk/client-s3

# 4. Create .env from .env.example and fill in your R2 values

# 5. Start
node --env-file=.env src/index.js
```

---

## 15. Implementation Order

**Phase A: Foundation** (blocking for everything else)
- `package.json`, `.env.example`, `.gitignore`
- `src/config.js`
- `src/index.js` (skeleton with static serving)

**Phase B: Services** (parallel — A must be done first)
- `src/services/r2.js` — all R2 operations
- `src/services/transcoder.js` — ffmpeg spawn + check

**Phase C: API Routes** (depends on B)
- `src/routes/upload.js` — POST /api/upload
- `src/routes/videos.js` — GET /api/videos, GET /api/videos/:id

**Phase D: Frontend** (parallel — C must be done first)
- `src/public/index.html` + `app.js` — upload form + video list
- `src/public/player.html` + `app.js` — video player + HLS.js

**Phase E: Polish** (depends on D)
- Startup checks (ffmpeg, R2 connectivity)
- Comprehensive error handling
- Responsive CSS
- Temp cleanup edge cases

---

## 16. Out of Scope

- Thumbnails / poster images
- Video deletion
- Video renaming / editing
- Authentication / authorization
- Pagination (explicitly excluded per requirements)
- Progress tracking during transcode (only upload progress to browser)
- Docker / containerization
- CI/CD
- Custom domain for R2 (r2.dev only)

---

## 17. Key References for Implementation

- **R2 S3 JS SDK:** https://developers.cloudflare.com/r2/examples/aws-sdk-js-v3/
- **R2 CORS:** https://developers.cloudflare.com/r2/buckets/cors/
- **hls.js API:** https://github.com/video-dev/hls.js/blob/master/docs/API.md
- **ffmpeg HLS:** https://ffmpeg.org/ffmpeg-formats.html#hls-2
- **Node.js v24 ESM:** `import.meta.dirname` and `import.meta.filename` are stable
- **Node.js v24 glob:** `import { glob } from 'node:fs/promises'` is stable
