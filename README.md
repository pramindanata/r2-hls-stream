# r2-stream

Upload MP4 videos, transcode to HLS (360p + 720p), store in Cloudflare R2, and stream via HLS.js — all through a single Node.js backend. Pure HTML/CSS/JS frontend, zero build steps.

## Prerequisites

- **Node.js v24+**
- **ffmpeg** — `sudo apt install ffmpeg` (Ubuntu) or `brew install ffmpeg` (macOS)
- **Cloudflare R2 bucket** with an API token (Object Read & Write)

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure your R2 credentials
cp .env.example .env
# Edit .env with your actual values

# 3. Start the server
npm start
```

Open **http://localhost:3000** — upload an MP4, then click the video card to play it.

## Configuration

Copy `.env.example` to `.env` and fill in:

| Variable | Description |
|----------|-------------|
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | R2 API access key |
| `R2_SECRET_ACCESS_KEY` | R2 API secret key |
| `R2_BUCKET_NAME` | R2 bucket name |
| `R2_PUBLIC_URL` | Public base URL (for logging) |
| `PORT` | Server port (default: `3000`) |

Your R2 API token needs **Object Read & Write** permissions. No CORS or public bucket access is required — all streaming goes through the backend proxy.

## Features

- **Upload** — drag-and-drop MP4, real-time progress bar, 500 MB limit
- **Transcode** — ffmpeg encodes to HLS at 360p (800k) and 720p (2800k) with AAC audio
- **Store** — all HLS files (.m3u8 + .ts segments) and metadata uploaded to R2
- **Stream** — HLS.js player with Auto / 360p / 720p quality switching
- **List** — all uploaded videos shown newest-first, no pagination

## Project Structure

```
src/
├── index.js              # Express server, startup checks, route mounting
├── config.js             # Env validation
├── routes/
│   ├── upload.js         # POST /api/upload
│   ├── videos.js         # GET /api/videos, GET /api/videos/:id
│   └── stream.js         # GET /api/stream/* — HLS proxy from R2
├── services/
│   ├── r2.js             # S3 client + all R2 operations
│   └── transcoder.js     # ffmpeg spawn + HLS encoding
└── public/
    ├── index.html        # Upload form + video list
    ├── player.html       # HLS.js video player
    ├── style.css         # Styles (dark theme, responsive)
    └── app.js            # Frontend logic
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/upload` | Upload MP4 → transcode → store in R2 |
| `GET` | `/api/videos` | List all uploaded videos |
| `GET` | `/api/videos/:id` | Get video metadata and stream URLs |
| `GET` | `/api/stream/*` | Proxy HLS files from R2 |

See [`docs/TRD.md`](docs/TRD.md) for full technical specifications.

## Architecture

```
Browser ──▶ Express ──▶ ffmpeg (transcode) ──▶ R2 (store)
   │                                              │
   └──── HLS stream (backend proxy) ◀─────────────┘
```

HLS files are streamed through the backend — the browser never talks directly to R2. No CORS configuration needed.
