# Technical Requirements Document: R2 Video Upload & HLS Streaming App

## 1. Overview

A Node.js v24 web application for uploading MP4 videos, converting them to HLS format (360p + 720p variants), storing all assets in a Cloudflare R2 bucket, and streaming back via HLS.js in the browser. The frontend is pure HTML/CSS/JS with zero build steps. All HLS traffic is proxied through the Node.js backend — the browser never talks directly to R2, eliminating the need for CORS or public bucket access on the R2 side.

### Core Features
1. **Upload Video** — Accept MP4 file via multipart form, transcode to HLS (360p + 720p), upload all HLS files and metadata to R2
2. **List Videos** — Show all uploaded videos with metadata, sorted newest-first (no pagination)
3. **Stream Video** — Play video in browser via HLS.js with quality switching (360p / 720p / Auto), streamed through the backend proxy

---

## 2. Architecture

```
┌──────────────┐     ┌─────────────────────────────────────┐     ┌──────────────┐
│   Browser    │────▶│         Node.js v24 (Express)         │────▶│  Cloudflare   │
│              │     │                                      │     │     R2        │
│  index.html  │     │  POST /api/upload  ──▶ ffmpeg (HLS)  │     │              │
│  player.html │     │  GET  /api/videos  ──▶ ListObjectsV2 │     │ videos/{id}/ │
│  hls.js CDN  │     │  GET  /api/stream/* ──▶ GetObject    │     │   master.m3u8│
│              │◀────│                                      │◀────│   360p/*.ts  │
└──────────────┘     └─────────────────────────────────────┘     │   720p/*.ts  │
      │                                                          └──────────────┘
      │  HLS streaming through backend proxy (same-origin, no CORS)    │
      └─────────────────────────────────────────────────────────────────┘
```

**Key architecture decisions:**

| Decision | Rationale |
|----------|-----------|
| HLS streamed through backend proxy | Same-origin requests — no R2 CORS needed, no public bucket required |
| HLS files stored in R2, not local disk | Stateless server, scalable, R2 is cheap durable storage |
| Node.js handles transcode + upload only | Separation of concerns — Node.js does heavy lifting, browser does playback |
| No build step on frontend | Zero tooling; hls.js loaded from CDN, vanilla JS |
| ESM modules (`"type": "module"`) | Node.js v24 has stable ESM with `import.meta.dirname` |
| `--env-file=.env` for config | Stable in Node.js v24, no `dotenv` package |

---

## 3. Technology Stack

| Component | Technology | Version |
|-----------|-----------|---------|
| Runtime | Node.js | v24 |
| HTTP Server | Express | ^4.21 |
| Module System | ESM | — |
| File Upload | multer | ^1.4.5 |
| R2 SDK | @aws-sdk/client-s3 | ^3.700 |
| Video Transcoding | ffmpeg CLI (spawn) | system-installed |
| Frontend | Vanilla HTML/CSS/JS | — |
| HLS Playback | hls.js (CDN) | v1.x |
| Video IDs | `crypto.randomUUID()` | built-in |
| Env Config | `--env-file=.env` | built-in (v24) |
| File Discovery | `fs/promises.readdir` (recursive walk) | built-in |

### npm Dependencies (production)

```json
"dependencies": {
  "express": "^4.21.0",
  "multer": "^1.4.5-lts.1",
  "@aws-sdk/client-s3": "^3.700.0"
}
```

**Only 3 dependencies.** No `dotenv`, no `uuid`, no `glob`, no `fluent-ffmpeg`.

---

## 4. Project File Structure

```
r2-stream/
├── package.json               # "type": "module", 3 deps, start/dev scripts
├── .env.example               # Template for R2 credentials
├── .env                       # Actual credentials (gitignored)
├── .gitignore                 # node_modules, .env, temp/, *.log
├── docs/
│   └── TRD.md                 # ← this document
├── temp/                      # Runtime temp directory (gitignored)
│   └── .gitkeep
└── src/
    ├── index.js               # Express app, startup checks, route mounting
    ├── config.js              # Env validation + frozen config object
    ├── routes/
    │   ├── upload.js          # POST /api/upload
    │   ├── videos.js          # GET /api/videos, GET /api/videos/:id
    │   └── stream.js          # GET /api/stream/* (HLS proxy)
    ├── services/
    │   ├── r2.js              # S3Client + all R2 operations
    │   └── transcoder.js      # ffmpeg spawn + transcodeToHLS
    └── public/
        ├── index.html         # Main page: upload form + video list
        ├── player.html        # Video player with HLS.js
        ├── style.css          # Dark theme, responsive, progress bar
        └── app.js             # All frontend logic (both pages)
```

---

## 5. Environment Configuration

### `.env` Variables

| Variable | Required | Description | Example |
|----------|----------|-------------|---------|
| `R2_ACCOUNT_ID` | Yes | Cloudflare account ID | `abc123...` |
| `R2_ACCESS_KEY_ID` | Yes | R2 API access key | `abc123...` |
| `R2_SECRET_ACCESS_KEY` | Yes | R2 API secret key | `xyz789...` |
| `R2_BUCKET_NAME` | Yes | R2 bucket name | `my-videos` |
| `R2_PUBLIC_URL` | Yes | Public base URL (used for logging) | `https://pub-abc.r2.dev` |
| `PORT` | No | HTTP server port | `3000` (default) |

### `src/config.js`

Validates all required vars at import time. Exports a frozen config object:

```js
export const config = Object.freeze({
  port: parseInt(process.env.PORT, 10) || 3000,
  r2: {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucketName: process.env.R2_BUCKET_NAME,
    publicUrl: process.env.R2_PUBLIC_URL.replace(/\/$/, ''),
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  },
});
```

### Startup Command

```bash
npm start
# → node --env-file=.env src/index.js
```

---

## 6. R2 Service Layer

**File:** `src/services/r2.js`

### S3Client Configuration

```js
const s3 = new S3Client({
  region: 'auto',
  endpoint: config.r2.endpoint,  // https://{ACCOUNT_ID}.r2.cloudflarestorage.com
  credentials: {
    accessKeyId: config.r2.accessKeyId,
    secretAccessKey: config.r2.secretAccessKey,
  },
});
```

### Exported Functions

#### `checkR2Connection()`
Verifies connectivity at startup by listing the bucket with `MaxKeys: 1`. Gives descriptive error messages:
- `AccessDenied` → "check your R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY"
- `NoSuchBucket` → "check R2_BUCKET_NAME"
- Other → raw SDK error message

#### `uploadFile(key, body, contentType)` → `Promise<string>`
Uploads a single file to R2 via `PutObjectCommand`. Returns the public URL. No ACL headers (R2 doesn't support them).

#### `uploadDirectory(localDir, r2Prefix)` → `Promise<string[]>`
Recursively uploads all files from a local directory. Uses a custom `walk()` generator that traverses the directory tree with `fs/promises.readdir({ withFileTypes: true })` — no `glob` dependency. Skips directories. Preserves relative paths (e.g., `360p/data_000.ts`).

#### `walk(dir)` — async generator
Internal helper. Uses `readdir` with `withFileTypes: true` to list entries. Recurses into subdirectories. Yields absolute file paths only.

#### `listVideoPrefixes()` → `Promise<string[]>`
Lists video IDs using `ListObjectsV2Command` with `Prefix: 'videos/'` and `Delimiter: '/'`. Extracts video IDs from `CommonPrefixes` (format: `videos/{videoId}/`).

#### `getJsonObject(key)` → `Promise<object>`
Fetches a JSON object from R2 via `GetObjectCommand`, reads the body stream, parses as JSON. Throws `NoSuchKey` if not found.

#### `streamFromR2(input)` → `Promise<{ body, statusCode, contentLength, contentRange }>`
Streams an object from R2 via `GetObjectCommand`. Returns the raw response with body stream, content length/range, and HTTP status code — designed for piping directly to an Express response.

### MIME Type Detection

| Extension | Content-Type |
|-----------|-------------|
| `.m3u8` | `application/vnd.apple.mpegurl` |
| `.ts` | `video/mp2t` |
| `.json` | `application/json` |
| other | `application/octet-stream` |

---

## 7. HLS Transcoder Service

**File:** `src/services/transcoder.js`

### `checkFfmpeg()` → `Promise<void>`

Spawns `ffmpeg -version`. Rejects with install instructions if not found. Called at startup.

### `transcodeToHLS(inputPath, outputDir, videoId)` → `Promise<{ outputDir, masterPlaylistPath }>`

#### ffmpeg Command

```
ffmpeg -i {inputPath} \
  -filter_complex "[0:v]split=2[v360][v720];[v360]scale=-2:360[v360out];[v720]scale=-2:720[v720out]" \
  -map "[v360out]" -map "[v720out]" -map 0:a:0 -map 0:a:0 \
  -c:v libx264 \
  -preset veryfast \
  -threads 4 \
  -c:a aac \
  -b:v:0 800k -maxrate:v:0 856k -bufsize:v:0 1200k \
  -b:v:1 2800k -maxrate:v:1 2996k -bufsize:v:1 4200k \
  -b:a:0 96k -b:a:1 128k \
  -flags +cgop -g 48 \
  -hls_time 6 -hls_playlist_type vod \
  -hls_segment_filename "{outputDir}/%v/data_%03d.ts" \
  -var_stream_map "v:0,a:0 v:1,a:1" \
  -master_pl_name "master.m3u8" \
  "{outputDir}/%v/playlist.m3u8" \
  -progress pipe:1 -nostats
```

#### Encoding Parameters

| Parameter | Value | Purpose |
|-----------|-------|---------|
| Video codec | `libx264` | H.264 — universal browser support |
| Audio codec | `aac` | Standard for HLS |
| Preset | `veryfast` | Balances encoding speed vs compression |
| Threads | `4` | Limits CPU thread usage to 4 |
| 360p scale | `-2:360` | Auto width, maintain aspect ratio, height 360 |
| 720p scale | `-2:720` | Auto width, maintain aspect ratio, height 720 |
| 360p bitrate | 800k video, 96k audio | Adequate SD quality |
| 720p bitrate | 2800k video, 128k audio | Good HD quality |
| GOP size | 48 frames | Keyframe every ~2s at 24fps |
| Closed GOP | `+cgop` | No cross-GOP references; clean segment boundaries |
| Segment duration | 6s (`-hls_time 6`) | Apple's recommended HLS sweet spot |
| Playlist type | `vod` | Static Video-on-Demand; adds `#EXT-X-ENDLIST` |

#### Output Structure

```
{outputDir}/
├── master.m3u8            # Multivariant playlist (references both variants)
├── 360p/
│   ├── playlist.m3u8      # 360p variant media playlist
│   ├── data_000.ts        # TS segments (~6s each)
│   ├── data_001.ts
│   └── ...
└── 720p/
    ├── playlist.m3u8      # 720p variant media playlist
    ├── data_000.ts
    ├── data_001.ts
    └── ...
```

#### Implementation

- Uses `child_process.spawn()` — not `exec` (avoids buffering large stderr)
- Creates variant subdirectories (`360p/`, `720p/`) before spawning ffmpeg
- Parses stderr for `out_time=` to log encoding progress
- Resolves on exit code 0, rejects with stderr tail on failure
- Wrapped in a Promise

---

## 8. API Routes

### 8.1 Upload — `POST /api/upload`

**File:** `src/routes/upload.js`

| Property | Detail |
|----------|--------|
| Content-Type | `multipart/form-data` |
| Fields | `video` (file, required), `title` (string, required) |
| File limit | 500 MB |
| Allowed types | `video/mp4` MIME or `.mp4` extension |

**Processing flow:**
1. multer writes file to `temp/{random}`
2. Validate file present, title non-empty, MIME type is `video/mp4`
3. Generate video ID: `crypto.randomUUID()`
4. Move file to `temp/{videoId}/input.mp4`
5. Create `temp/{videoId}/output/` directory
6. Call `transcodeToHLS()` — produces HLS files in `temp/{videoId}/output/`
7. Call `uploadDirectory()` — uploads all HLS files to `videos/{videoId}/` in R2
8. Create `metadata.json` and upload to `videos/{videoId}/metadata.json`
9. Delete `temp/{videoId}/` (cleanup)
10. Return 201 response

**Success Response (201):**
```json
{
  "videoId": "550e8400-e29b-41d4-a716-446655440000",
  "title": "My Vacation Video",
  "originalFilename": "vacation.mp4",
  "uploadDate": "2026-07-11T12:00:00.000Z",
  "masterPlaylistUrl": "/api/stream/videos/550e8400.../master.m3u8"
}
```

**Error Responses:**
- `400` — No file, wrong type, missing title
- `413` — File > 500 MB
- `500` — ffmpeg failure, R2 upload failure, or other processing error
- On error: temp files are cleaned up (best-effort)

---

### 8.2 Video List — `GET /api/videos`

**File:** `src/routes/videos.js`

**Processing flow:**
1. `listVideoPrefixes()` → array of video IDs
2. For each ID → fetch `videos/{id}/metadata.json` from R2
3. Build response array with `masterPlaylistUrl: /api/stream/videos/{id}/master.m3u8`
4. Sort by `uploadDate` descending
5. Return 200

**Success Response (200):**
```json
[
  {
    "videoId": "550e8400-...",
    "title": "My Vacation Video",
    "originalFilename": "vacation.mp4",
    "uploadDate": "2026-07-11T12:00:00.000Z",
    "masterPlaylistUrl": "/api/stream/videos/550e8400.../master.m3u8"
  }
]
```

**Error Responses:**
- `500` — R2 listing or fetch failure

---

### 8.3 Video Detail — `GET /api/videos/:id`

**File:** `src/routes/videos.js`

**Processing flow:**
1. Fetch `videos/{id}/metadata.json` from R2
2. Return full metadata with variant URLs

**Success Response (200):**
```json
{
  "videoId": "550e8400-...",
  "title": "My Vacation Video",
  "originalFilename": "vacation.mp4",
  "uploadDate": "2026-07-11T12:00:00.000Z",
  "masterPlaylistUrl": "/api/stream/videos/550e8400.../master.m3u8",
  "variants": {
    "360p": "/api/stream/videos/550e8400.../360p/playlist.m3u8",
    "720p": "/api/stream/videos/550e8400.../720p/playlist.m3u8"
  }
}
```

**Error Responses:**
- `404` — Video not found in R2
- `500` — R2 fetch failure

---

### 8.4 HLS Stream Proxy — `GET /api/stream/*`

**File:** `src/routes/stream.js`

Proxies HLS files from R2 through the backend. The browser requests `.m3u8` and `.ts` files from the same origin as the web app, eliminating CORS issues and the need for public R2 access.

**Route pattern:** `/api/stream/:key(.*)` — the `(.*)` captures the full object key including slashes.

**Processing flow:**
1. Extract key from `req.params.key` (e.g., `videos/{id}/master.m3u8`)
2. Forward `Range` header if present (essential for byte-range `GET` on `.ts` segments)
3. Call `streamFromR2()` — fetches object from R2 via authenticated S3 API
4. Set `Content-Type` based on file extension
5. Set `Accept-Ranges: bytes`
6. If range request → `206` with `Content-Range` and `Content-Length`
7. If full request → set `Content-Length`
8. Pipe R2 response body to client

**MIME types set by extension:**
| Extension | Content-Type |
|-----------|-------------|
| `.m3u8` | `application/vnd.apple.mpegurl` |
| `.ts` | `video/mp2t` |
| `.json` | `application/json` |

---

## 9. Frontend

### 9.1 Pages

| File | Route | Purpose |
|------|-------|---------|
| `index.html` | `/` | Upload form + video list |
| `player.html` | `/player.html?id={videoId}` | HLS video player |
| `style.css` | `/style.css` | All styles (shared by both pages) |
| `app.js` | `/app.js` | All frontend logic (detects page type) |

### 9.2 Main Page (`index.html`)

**Layout:**
- Header: "Video Stream" with gradient text
- Upload card: file drop zone (accepts `.mp4`), title input, upload button
- Progress bar: shown during upload, percentage display
- Video grid: card layout (responsive, 2–3 columns)
- Each card: title, filename, upload date; click navigates to player
- Empty state: "No videos uploaded yet"
- Error messages for upload failures

**Upload flow:**
- Uses `XMLHttpRequest` (not `fetch`) — required for `upload.onprogress`
- `xhr.upload.onprogress` → updates progress bar percentage
- POST FormData to `/api/upload`
- On success: resets form, refreshes video list
- Client-side validation: file required, `.mp4` extension, title required
- Drag-and-drop: visual feedback on `dragover`/`dragleave`

### 9.3 Player Page (`player.html`)

**Layout:**
- Back link: "← Back to videos"
- Video title
- `<video>` element in 16:9 container
- Quality selector: Auto | 360p | 720p buttons
- Loading spinner (hidden when `MANIFEST_PARSED` fires)
- Error message area

**HLS.js initialization:**
```js
const params = new URLSearchParams(window.location.search);
const videoId = params.get('id');

// Fetch metadata
const data = await fetch(`/api/videos/${videoId}`).then(r => r.json());

if (Hls.isSupported()) {
  const hls = new Hls();
  hls.loadSource(data.masterPlaylistUrl);  // /api/stream/videos/{id}/master.m3u8
  hls.attachMedia(videoEl);
} else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
  videoEl.src = data.masterPlaylistUrl;  // Safari native HLS
}
```

**Quality switching:**
- `hls.currentLevel = -1` → Auto (default)
- `hls.currentLevel = 0` → 360p
- `hls.currentLevel = 1` → 720p
- Active button highlighted

**Error handling:**
- `NETWORK_ERROR` (fatal) → show error message, destroy hls
- `MEDIA_ERROR` (fatal) → attempt `hls.recoverMediaError()`
- Other fatal → show error message, destroy hls

### 9.4 Styling (`style.css`)

- Dark theme with CSS custom properties
- Responsive: single column on mobile, grid on desktop (breakpoint: 600px)
- Smooth transitions on card hover (lift + border glow)
- CSS-only loading spinner animation
- Progress bar with animated width
- Error state styling (red background, red border)

---

## 10. R2 Bucket Object Structure

```
{bucket}/
  videos/
    {videoId}/
      metadata.json          # { videoId, title, originalFilename, uploadDate }
      master.m3u8            # Multivariant HLS playlist
      360p/
        playlist.m3u8        # 360p variant media playlist
        data_000.ts          # TS segments (~6s each)
        data_001.ts
        ...
      720p/
        playlist.m3u8        # 720p variant media playlist
        data_000.ts
        data_001.ts
        ...
```

**R2 configuration notes:**
- Public access (`r2.dev`) is **not required** — all streaming goes through the backend proxy
- CORS configuration is **not required** — all requests are same-origin
- API token needs **Object Read & Write** permissions
- Bucket naming is case-sensitive

---

## 11. Data Flows

### Upload Sequence

```
1.  Browser: User selects MP4 + enters title → clicks Upload
2.  Browser: XHR sends multipart/form-data to POST /api/upload
3.  multer: Writes file to temp/<random>.mp4
4.  Route: Validates file type (MIME + extension), generates UUID
5.  Route: Moves file → temp/{uuid}/input.mp4
6.  Route: Creates temp/{uuid}/output/{360p,720p}/
7.  Transcoder: Spawns ffmpeg, encodes MP4 → HLS (360p + 720p)
8.  R2: uploadDirectory() walks output dir via readdir walker, uploads each file
9.  R2: uploadFile() uploads metadata.json
10. Route: Deletes temp/{uuid}/ (cleanup)
11. Express: Returns 201 JSON with masterPlaylistUrl: /api/stream/videos/{uuid}/master.m3u8
12. Browser: Refreshes video list, clears form
```

### Stream Sequence

```
1.  Browser: User clicks video card → navigates to player.html?id={uuid}
2.  Browser: fetch GET /api/videos/{uuid} → gets masterPlaylistUrl
3.  Browser: Initializes hls.js with /api/stream/videos/{uuid}/master.m3u8
4.  hls.js → Browser: HTTP GET /api/stream/videos/{uuid}/master.m3u8
5.  Backend: streamFromR2() → GetObjectCommand → R2 returns master.m3u8
6.  Backend: Pipes response with Content-Type: application/vnd.apple.mpegurl
7.  hls.js: Parses master playlist, selects quality level
8.  hls.js → Browser: HTTP GET /api/stream/videos/{uuid}/{variant}/playlist.m3u8
9.  Backend: Fetches variant playlist from R2, streams back
10. hls.js → Browser: HTTP GET /api/stream/videos/{uuid}/{variant}/data_000.ts (with Range header)
11. Backend: Forwards Range header to R2 → 206 with Content-Range → streams back
12. Browser: Video plays in <video> element
```

---

## 12. Error Handling Matrix

| Scenario | Detection | Response |
|----------|-----------|----------|
| Missing .env vars | `config.js` at import time | Exit with message listing missing vars |
| ffmpeg not installed | `checkFfmpeg()` at startup | Exit: "Install with: sudo apt install ffmpeg" |
| R2 connection failed | `checkR2Connection()` at startup | Exit with specific error (AccessDenied, NoSuchBucket, etc.) |
| No file in upload | multer — `!req.file` | 400: "No video file uploaded" |
| Wrong file type | multer `fileFilter` or manual check | 400: "Only MP4 files are allowed" |
| File > 500 MB | multer `LIMIT_FILE_SIZE` | 413: "File too large (max 500MB)" |
| Missing title | Manual check | 400: "Title is required" |
| ffmpeg transcode fails | spawn exit code ≠ 0 | 500: "ffmpeg exited with code N" + temp cleanup |
| R2 upload fails | PutObject throws | 500: propagated error + temp cleanup |
| R2 list fails | ListObjectsV2 throws | 500: "Failed to list videos" |
| Video not found | GetObject `NoSuchKey` | 404: "Video not found" |
| hls.js network error | `Hls.Events.ERROR` (fatal, NETWORK) | Show error in player, destroy hls |
| hls.js media error | `Hls.Events.ERROR` (fatal, MEDIA) | `hls.recoverMediaError()` |
| Browser no HLS support | `!Hls.isSupported()` + no native | Show "Your browser does not support HLS" |

---

## 13. Startup Checks

On `npm start`, the server runs two checks before listening:

1. **`checkFfmpeg()`** — spawns `ffmpeg -version`. If not found: exits with install instructions.
2. **`checkR2Connection()`** — lists bucket with `MaxKeys: 1`. If `AccessDenied`: exits with credential hint. If `NoSuchBucket`: exits with bucket name hint.

The `temp/` directory is created automatically at startup via `mkdir({ recursive: true })`.

---

## 14. Prerequisites & Setup

### System
- Node.js v24+
- ffmpeg (`sudo apt install ffmpeg` on Ubuntu)

### R2
1. Create an R2 bucket in Cloudflare Dashboard
2. Create an API Token with **Object Read & Write** permissions
3. Copy Account ID, Access Key ID, Secret Access Key, Bucket Name
4. (Optional) Enable r2.dev public access — only needed for debugging; the app streams through the backend proxy

### Setup

```bash
# 1. Clone / create project directory
cd r2-stream

# 2. Install dependencies
npm install

# 3. Create .env from template
cp .env.example .env
# Edit .env with your actual R2 credentials

# 4. Start
npm start
# → http://localhost:3000
```

---

## 15. API Summary

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/upload` | Upload MP4 → transcode to HLS → store in R2 |
| GET | `/api/videos` | List all uploaded videos |
| GET | `/api/videos/:id` | Get single video metadata + URLs |
| GET | `/api/stream/*` | Proxy HLS files from R2 (`.m3u8`, `.ts`) |

---

## 16. Key Design Decisions & Rationale

| Decision | Why |
|----------|-----|
| **Stream through backend proxy** | Eliminates CORS entirely. No public R2 access needed. Same-origin requests. |
| **ffmpeg via `spawn` (not fluent-ffmpeg)** | fluent-ffmpeg is deprecated. Raw `spawn` gives full control. |
| **`preset veryfast`, `threads 4`** | Balances transcode speed vs quality. Limits CPU usage. |
| **ESM (`"type": "module"`)** | `import.meta.dirname` is stable in v24. Modern standard. |
| **`--env-file=.env`** | Built into Node.js v24. No `dotenv` dependency. |
| **`crypto.randomUUID()`** | Built into Node.js. No `uuid` dependency. |
| **`readdir` recursive walk (not `glob`)** | Simpler, more explicit. No pattern matching needed. `glob` is overkill for listing files. |
| **Metadata in R2 (per-video `metadata.json`)** | No local database. All state in R2. Self-contained per video. |
| **hls.js CDN** | No frontend build step. Single `<script>` tag. |
| **XHR for upload (not fetch)** | Only XHR supports `upload.onprogress` for real progress bars. |
| **No thumbnails** | Simplicity. Can be added via ffmpeg screenshot generation. |
| **No pagination** | Explicit requirement. |
| **No auth** | Videos are public by design. |

---

## 17. Out of Scope

- Thumbnails / poster images
- Video deletion
- Video renaming / editing
- Authentication / authorization
- Pagination
- Docker / containerization
- CI/CD
- Custom domain for R2
- Progress tracking during transcode (only upload progress shown to user)
- Concurrent upload queueing
- DRM / encryption
